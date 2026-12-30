import { renderSVG } from "uqr";
import { useT } from "../i18n";

export function QrCode({ url, className }: { url: string; className: string }) {
  const t = useT();
  // uqr draws the modules locally, including the four-module white quiet zone.
  return <div role="img" aria-label={t("common.qrCodeAria", { url })}
    className={`shrink-0 overflow-hidden rounded-xl bg-white [&>svg]:size-full [&>svg]:[shape-rendering:crispEdges] ${className}`}
    dangerouslySetInnerHTML={{ __html: renderSVG(url, { border: 4 }) }} />;
}
