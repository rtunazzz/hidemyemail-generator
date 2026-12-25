import AppKit
import Darwin
import Foundation

// WebKit rejects passkey and security key requests in an embedded web view unless
// the app holds Apple's restricted web-browser entitlement, which an identity-free
// build cannot carry. These accounts sign in through an installed browser instead.

struct SignInBrowser: Equatable {
  let name: String
  let executableURL: URL

  private static let candidates = [
    ("Google Chrome", "com.google.Chrome"),
    ("Microsoft Edge", "com.microsoft.edgemac"),
    ("Brave", "com.brave.Browser"),
    ("Vivaldi", "com.vivaldi.Vivaldi"),
    ("Chromium", "org.chromium.Chromium"),
  ]

  static func installed() -> SignInBrowser? {
    for (name, identifier) in candidates {
      if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: identifier),
        let executable = Bundle(url: app)?.executableURL
      {
        return SignInBrowser(name: name, executableURL: executable)
      }
    }
    return nil
  }
}

enum BrowserSignInError: LocalizedError, Equatable {
  case launchFailed
  case closed
  case protocolFailure(String)

  var errorDescription: String? {
    switch self {
    case .launchFailed: "The browser could not be opened."
    case .closed: "The browser was closed before sign-in finished."
    case .protocolFailure(let message): "The browser reported an error: \(message)"
    }
  }
}

/// A private browser window controlled over inherited pipes. No debugging port is
/// opened, and the temporary profile is deleted when the browser exits.
final class BrowserSignInSession: @unchecked Sendable {
  private static let profilePrefix = "HideMyEmail-SignIn-"
  private static let cleanup = DispatchGroup()

  let profileURL: URL
  private let processID: pid_t
  private let input: FileHandle
  private let output: FileHandle
  private let queue = DispatchQueue(label: "BrowserSignInSession")
  private let closeLock = NSLock()
  private var isClosed = false
  private var buffer = Data()
  private var nextID = 0

  init(executableURL: URL, startURL: URL) throws {
    profileURL = FileManager.default.temporaryDirectory
      .appendingPathComponent(
        "\(Self.profilePrefix)\(getpid())-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: profileURL,
      withIntermediateDirectories: false,
      attributes: [.posixPermissions: 0o700]
    )
    let commands = Pipe()
    let responses = Pipe()
    input = commands.fileHandleForWriting
    output = responses.fileHandleForReading
    // A browser that quits mid-command must surface an error, not SIGPIPE the app.
    _ = fcntl(input.fileDescriptor, F_SETNOSIGPIPE, 1)

    do {
      processID = try Self.spawn(
        executableURL,
        arguments: [
          "--user-data-dir=\(profileURL.path)",
          "--remote-debugging-pipe",
          "--no-first-run",
          "--no-default-browser-check",
          startURL.absoluteString,
        ],
        commands: commands.fileHandleForReading.fileDescriptor,
        responses: responses.fileHandleForWriting.fileDescriptor
      )
    } catch {
      Self.removeProfile(at: profileURL)
      throw error
    }
    try? commands.fileHandleForReading.close()
    try? responses.fileHandleForWriting.close()
  }

  deinit { close() }

  func cookies() async throws -> [HTTPCookie] {
    try await withCheckedThrowingContinuation { continuation in
      queue.async {
        continuation.resume(with: Result { try self.readCookies() })
      }
    }
  }

  func close() {
    closeLock.lock()
    defer { closeLock.unlock() }
    guard !isClosed else { return }
    isClosed = true

    let processID = processID
    let profileURL = profileURL
    kill(processID, SIGTERM)
    // User-initiated so that quitting the app never waits on throttled work.
    DispatchQueue.global(qos: .userInitiated).async(group: Self.cleanup) {
      var status: Int32 = 0
      let deadline = Date().addingTimeInterval(5)
      while waitpid(processID, &status, WNOHANG) == 0 {
        if Date() > deadline {
          kill(processID, SIGKILL)
          waitpid(processID, &status, 0)
          break
        }
        usleep(50_000)
      }
      Self.removeProfile(at: profileURL)
    }
  }

  /// Blocks until closed browsers have exited and their profiles are gone. The
  /// profile holds a signed-in session, so it must not outlive the app.
  static func waitForCleanup() {
    _ = cleanup.wait(timeout: .now() + 8)
  }

  /// Removes profiles left by an app process that crashed or was killed.
  static func removeStaleProfiles(
    in directory: URL = FileManager.default.temporaryDirectory
  ) {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    for name in names where name.hasPrefix(profilePrefix) {
      let owner = name.dropFirst(profilePrefix.count).prefix { $0 != "-" }
      guard let processID = pid_t(owner), processID > 0,
        kill(processID, 0) == -1, errno == ESRCH
      else { continue }
      removeProfile(at: directory.appendingPathComponent(name, isDirectory: true))
    }
  }

  private static func removeProfile(at url: URL) {
    // Browser helper processes can still be writing just after the browser exits.
    for attempt in 1...5 {
      do {
        try FileManager.default.removeItem(at: url)
        return
      } catch {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        if attempt == 5 {
          iCloudSignInLog.error("Could not delete the temporary browser profile")
        } else {
          usleep(200_000)
        }
      }
    }
  }

  private func readCookies() throws -> [HTTPCookie] {
    // Browsers keep running on macOS after their last window closes.
    let targets = try call("Target.getTargets")["targetInfos"] as? [[String: Any]] ?? []
    guard targets.contains(where: { $0["type"] as? String == "page" }) else {
      throw BrowserSignInError.closed
    }
    let cookies = try call("Storage.getCookies")["cookies"] as? [[String: Any]] ?? []
    return cookies.compactMap(Self.cookie)
  }

  private func call(_ method: String) throws -> [String: Any] {
    nextID += 1
    let id = nextID
    var message = try JSONSerialization.data(withJSONObject: ["id": id, "method": method])
    message.append(0)
    do {
      try input.write(contentsOf: message)
    } catch {
      throw BrowserSignInError.closed
    }

    while true {
      while let end = buffer.firstIndex(of: 0) {
        let data = Data(buffer[buffer.startIndex..<end])
        buffer = Data(buffer[buffer.index(after: end)...])
        guard let reply = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          reply["id"] as? Int == id
        else { continue }
        if let error = reply["error"] as? [String: Any] {
          throw BrowserSignInError.protocolFailure(error["message"] as? String ?? method)
        }
        return reply["result"] as? [String: Any] ?? [:]
      }
      let chunk = output.availableData
      guard !chunk.isEmpty else { throw BrowserSignInError.closed }
      buffer.append(chunk)
    }
  }

  static func cookie(from value: [String: Any]) -> HTTPCookie? {
    guard let name = value["name"] as? String,
      let content = value["value"] as? String,
      let domain = value["domain"] as? String
    else { return nil }
    return HTTPCookie(properties: [
      .name: name,
      .value: content,
      .domain: domain,
      .path: value["path"] as? String ?? "/",
    ])
  }

  private static func spawn(
    _ executableURL: URL,
    arguments: [String],
    commands: Int32,
    responses: Int32
  ) throws -> pid_t {
    // The browser expects descriptors 3 and 4. Move ours clear of both first so
    // that wiring up one cannot overwrite the other.
    let commandSource = fcntl(commands, F_DUPFD_CLOEXEC, 10)
    let responseSource = fcntl(responses, F_DUPFD_CLOEXEC, 10)
    defer {
      Darwin.close(commandSource)
      Darwin.close(responseSource)
    }
    guard commandSource >= 0, responseSource >= 0 else { throw BrowserSignInError.launchFailed }

    var actions: posix_spawn_file_actions_t?
    var attributes: posix_spawnattr_t?
    posix_spawn_file_actions_init(&actions)
    posix_spawnattr_init(&attributes)
    defer {
      posix_spawn_file_actions_destroy(&actions)
      posix_spawnattr_destroy(&attributes)
    }
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT))
    for descriptor in Int32(0)...2 {
      posix_spawn_file_actions_addopen(&actions, descriptor, "/dev/null", O_RDWR, 0)
    }
    posix_spawn_file_actions_adddup2(&actions, commandSource, 3)
    posix_spawn_file_actions_adddup2(&actions, responseSource, 4)
    disclaimResponsibility(&attributes)

    var argv = ([executableURL.path] + arguments).map { strdup($0) }
    argv.append(nil)
    defer { argv.forEach { free($0) } }
    var processID: pid_t = 0
    guard
      posix_spawn(&processID, executableURL.path, &actions, &attributes, argv, environ) == 0
    else {
      throw BrowserSignInError.launchFailed
    }
    return processID
  }

  /// Makes macOS apply the browser's own passkey and Bluetooth permissions instead
  /// of this app's. The function has no public header, so its absence is tolerated.
  private static func disclaimResponsibility(_ attributes: inout posix_spawnattr_t?) {
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    guard
      let symbol = dlsym(
        UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim")
    else { return }
    _ = unsafeBitCast(symbol, to: Disclaim.self)(&attributes, 1)
  }
}
