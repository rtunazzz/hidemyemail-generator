# Hide My Email Generator for Chrome

1. Open `chrome://extensions` in Chrome 116 or later.
2. Turn on **Developer mode**, choose **Load unpacked**, and select this `chrome-extension` folder.
3. Sign in to your iCloud+ account at `https://www.icloud.com/`. Open **Hide My Email Generator** from the Extensions menu in the toolbar.

- **Generate** creates addresses one at a time and shows the results Apple has confirmed.
- **Addresses** loads active and inactive addresses directly from iCloud, including previously generated addresses.
- **Scheduler** creates addresses until it reaches the target. After an Apple rate limit, it waits for the configured cooldown of 30 to 120 minutes. The default is 32 minutes. If Apple supplies a longer wait, the scheduler honors it.

You can close the panel while a schedule runs. The Scheduler shows the current status and a **Next attempt in** countdown during cooldown. Keep Chrome and an iCloud tab open. If the tab closes or Chrome suspends it, the job waits until an iCloud tab becomes available. If Apple ends the session, sign in to the same account and select **Resume**. A retry due while the device is asleep waits until it wakes.

Chrome sends the matching cookies directly from the iCloud tab. The extension stores the latest job's status and generated addresses in this Chrome profile. The full **Addresses** list comes from iCloud. The extension uses private APIs that may change when Apple updates iCloud.

Run the local checks from the repository root with `node --test tests/test_chrome_extension.mjs`.
