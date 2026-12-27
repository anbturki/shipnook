import { COMMAND } from "./product.ts";

export const SETUP_USAGE = `Usage: ${COMMAND} setup [FOLDER] [settings]

Writes a folder with all that the server needs, and starts it with Docker. It asks
for what you leave out. With --yes it asks nothing and takes the defaults.

  --port PORT             of the API, on 127.0.0.1 (3930)
  --apps-port PORT        of the deployed apps (the one after --port)
  --apps-url URL          the address apps get names below, such as
                          https://example-apps.com (http://localhost and the port)
  --isolation KIND        gvisor or container (gvisor when your Docker has it)
  --settings FILE         a JSON file with any of these, such as {"port": 3930}
  --yes                   ask nothing
`;

/** Also what a settings file can hold. */
export const SETTINGS = ["port", "apps-port", "apps-url", "isolation"] as const;
export type SettingName = (typeof SETTINGS)[number];
export const SWITCHES = ["yes", "help"] as const;
export type SwitchName = (typeof SWITCHES)[number];
