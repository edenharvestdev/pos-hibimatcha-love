import { translations } from "./i18n";

// Localized text for a server error's appCode, else the server's message.
export function errorText(err, t, fallback) {
  const key = `appError.${err?.data?.appCode}`;
  if (translations[key]) return t(key);
  return err?.message || fallback;
}
