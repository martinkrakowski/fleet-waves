/**
 * The `/settings` page: the first-run setup client only when the setup mode
 * switch is exactly `1`, and a short note elsewhere. The switch is decoded once
 * at this boundary through one schema; every later read uses the decoded value.
 */
import { createElement } from "react";
import { createCodec } from "@fleet/shared";
import type { CodecEnv } from "@fleet/shared";

import { SettingsClient } from "./settings-client";
import styles from "./settings.module.css";

export const dynamic = "force-dynamic";

const envCodec = createCodec(
  "web.settings.switch",
  {
    kind: "object",
    exact: true,
    fields: {
      FLEET_SETUP_MODE: {
        optional: { kind: "nullable", of: { kind: "string", maxLength: 16 } },
      },
    },
  },
  { isProxy: () => false } satisfies CodecEnv,
);

function setupModeEnabled(): boolean {
  const decoded = envCodec.decode({ FLEET_SETUP_MODE: process.env.FLEET_SETUP_MODE });
  return decoded.ok && decoded.value.FLEET_SETUP_MODE === "1";
}

export default function SettingsPage() {
  if (!setupModeEnabled()) {
    return createElement(
      "main",
      { className: styles.page },
      createElement("h1", null, "Settings"),
      createElement(
        "p",
        { className: styles.muted },
        "Editing settings runs in `fleet-v2 setup --ui`.",
      ),
    );
  }
  return createElement(SettingsClient);
}
