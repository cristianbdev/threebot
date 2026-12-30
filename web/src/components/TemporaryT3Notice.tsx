import { useT } from "../i18n";

/** T3 Code runs, but not as a background service: why, and how to change that, in the gateway's words. */
export function TemporaryT3Notice({ lines }: { lines: string[] }) {
  const t = useT();
  return (
    <div role="alert" className="mb-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-[12.5px] text-amber-300">
      <div className="font-medium">{t("setup.runtime.temporary")}</div>
      <p className="mt-1 whitespace-pre-wrap text-muted wrap-anywhere">{lines.join("\n")}</p>
    </div>
  );
}
