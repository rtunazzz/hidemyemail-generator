// Chrome serializes this function into the iCloud tab. It uses the tab's normal
// credentials and returns only the data needed by the extension.
export async function requestInICloud(action, input) {
  if (location.origin !== "https://www.icloud.com") return { error: "tab" };

  async function request(url, payload) {
    try {
      const response = await fetch(url, {
        credentials: "include",
        mode: "cors",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(7_000),
        ...(payload && {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify(payload),
        }),
      });
      return {
        ok: response.ok,
        status: response.status,
        retryAfter: response.headers.get("Retry-After"),
        data: await response.json().catch(() => null),
      };
    } catch {
      return { error: "network" };
    }
  }

  function failure(response) {
    if (response.error) return { error: response.error };
    const error = response.data?.error;
    const code = error?.errorCode ?? error?.code ?? error;
    if (response.status === 429 || String(code) === "-41015") {
      const header = response.retryAfter;
      const seconds = Number(error?.retryAfter ?? response.data?.retryAfter);
      const headerTime = !header ? 0 : /^\d+$/.test(header)
        ? Date.now() + Number(header) * 1_000
        : Date.parse(header);
      const bodyTime = seconds > 0 ? Date.now() + seconds * 1_000 : 0;
      const retryAt = Math.max(headerTime || 0, bodyTime);
      return { error: "rate", retryAt: Number.isFinite(retryAt) ? retryAt : 0 };
    }
    const reason = String(error?.errorMessage ?? error?.message ?? response.data?.reason ?? error ?? "");
    if ([401, 403, 421].includes(response.status) || /invalid.*session|x-apple-webauth-user/i.test(reason)) {
      return { error: "auth" };
    }
    return { error: "service" };
  }

  const setup = await request("https://setup.icloud.com/setup/ws/1/validate");
  if (!setup.ok || !setup.data?.dsInfo) return failure(setup);
  const data = setup.data;
  if (data.dsInfo.isHideMyEmailFeatureAvailable === false) return { error: "unavailable" };
  const dsid = String(data.dsInfo.dsid ?? "");
  if (!/^\d{1,24}$/.test(dsid)) return { error: "service" };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dsid));
  const account = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (input.account && account !== input.account) return { error: "account" };

  const serviceUrl = data.webservices?.maildomainws?.url;
  let service;
  if (typeof serviceUrl === "string") {
    try {
      service = new URL(serviceUrl);
    } catch {
      return { error: "service" };
    }
  }
  const partition = String(data.userPartition ?? "");
  const host = service?.hostname ?? (/^\d{1,6}$/.test(partition) ? `p${partition}-maildomainws.icloud.com` : "");
  if (!/^(?:p\d+-)?maildomainws\.icloud\.com$/.test(host) ||
      (service && (service.protocol !== "https:" || service.port || service.username || service.password))) {
    return { error: "service" };
  }
  if (action === "status") return { account };

  const build = Array.from(document.scripts, script =>
    /^https:\/\/www\.icloud\.com\/system\/icloud\.com\/(\d+Build\d+)\//i.exec(script.src)?.[1],
  ).find(Boolean) ?? "2642Build35";
  const params = new URLSearchParams({
    clientBuildNumber: build, clientMasteringNumber: build, clientId: "", dsid,
  });
  const path = { list: "v2/hme/list", generate: "v1/hme/generate", reserve: "v1/hme/reserve" };
  if (!Object.hasOwn(path, action)) return { error: "input" };
  const payload = action === "generate" ? { langCode: "en-us" }
    : action === "reserve" ? { hme: input.email, label: input.label, note: "" } : undefined;
  const response = await request(`https://${host}/${path[action]}?${params}`, payload);
  if (!response.ok || response.data?.success !== true) return failure(response);

  const result = response.data.result;
  const isEmail = value => typeof value === "string" && value.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
  if (action === "reserve") return { ok: true };
  if (action === "generate") return isEmail(result?.hme) ? { email: result.hme } : { error: "service" };
  if (!Array.isArray(result?.hmeEmails)) return { error: "service" };
  if (result.hmeEmails.some(row => !isEmail(row?.hme) || typeof row.isActive !== "boolean")) {
    return { error: "service" };
  }
  return {
    addresses: result.hmeEmails.map(row => ({
      email: row.hme,
      label: typeof row.label === "string" ? row.label : "",
      active: row.isActive,
      createdAt: Number.isFinite(row.createTimestamp) ? row.createTimestamp : null,
    })),
  };
}
