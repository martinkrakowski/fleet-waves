// Nitro startup plugin: keep Node's experimental warning about SQLite out of the API log. It only
// installs the warning filter; it never loads SQLite itself and never stops the server from starting.
import { installSqliteWarningFilter } from "@fleet/work-execution";

const definePlugin =
  typeof defineNitroPlugin === "function"
    ? defineNitroPlugin
    : <T>(plugin: T) => plugin;

export default definePlugin(() => {
  installSqliteWarningFilter();
});
