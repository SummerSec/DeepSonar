import type { ReactNode } from "react";

/** 业务图标共用 24 格画板；色彩由所在控件决定，不表达任务状态。 */
function glyph(name: string, shape: ReactNode) {
  return function BusinessIcon({ size = 20, className }: { size?: number; className?: string }) {
    return <svg data-symbol={name} aria-hidden="true" focusable="false" width={size} height={size}
      className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round">{shape}</svg>;
  };
}

export const Sonar = glyph("sonar", <>
  <path d="M12 2.5a9.5 9.5 0 1 0 9.5 9.5M12 6.7a5.3 5.3 0 1 0 5.3 5.3M12 12l7.8-7.8" />
  <circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none" />
</>);

export const Project = glyph("project", <>
  <path d="M2.5 9V6a2 2 0 0 1 2-2H9l2.5 2.5h8a2 2 0 0 1 2 2V10" />
  <path d="M2.5 9.5h19V17a3 3 0 0 1-3 3h-13a3 3 0 0 1-3-3Z" fill="currentColor" fillOpacity=".15" />
  <path d="M14.5 15.5h3" />
</>);

export const Agent = glyph("agent", <>
  <path d="M12 6V3M2 12v3m20-3v3" />
  <circle cx="12" cy="3" r="1.6" fill="currentColor" stroke="none" />
  <rect x="4" y="6.5" width="16" height="14" rx="5" />
  <rect x="7" y="10" width="10" height="6.5" rx="3.25" fill="currentColor" fillOpacity=".16" stroke="none" />
  <path d="M9.5 12.5v1.6m5-1.6v1.6" strokeWidth="2.3" />
</>);

export const Market = glyph("market", <>
  <path d="M4.5 12v6a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6M10 20v-5h4v5" />
  <path d="M2.5 9.2 5 4h14l2.5 5.2a3.17 3.17 0 0 1-6.33 0 3.17 3.17 0 0 1-6.34 0 3.17 3.17 0 0 1-6.33 0Z" fill="currentColor" fillOpacity=".15" />
</>);

export const ImageLayers = glyph("image-layers", <>
  <path d="m12 3 9.5 5-9.5 5-9.5-5Z" fill="currentColor" fillOpacity=".15" />
  <path d="m2.5 12.3 9.5 5 9.5-5m-19 4.3 9.5 5 9.5-5" />
</>);

export const Device = glyph("device", <>
  <rect x="5.5" y="2.5" width="13" height="19" rx="3.5" />
  <path d="M10 5.5h4m-3.5 13h3" />
</>);

export const Overview = glyph("overview", <>
  <rect x="3" y="3.5" width="18" height="17" rx="3" />
  <path d="M3 9h18m-11 0v11" />
</>);

export const MapGraph = glyph("map", <>
  <path d="M8 12h2.5Q12 12 12 10.5v-3Q12 6 13.5 6H16m-6 6q2 0 2 2v2.5q0 1.5 1.5 1.5H16" />
  <circle cx="5.5" cy="12" r="2.7" /><circle cx="18.5" cy="6" r="2.7" /><circle cx="18.5" cy="18" r="2.7" />
</>);

export const Evidence = glyph("evidence", <>
  <rect x="5" y="5" width="14" height="16" rx="3" />
  <rect x="9" y="2.5" width="6" height="5" rx="1.8" fill="var(--panel)" />
  <path d="M9 12h6m-6 4h4" />
</>);

export const Finding = glyph("finding", <>
  <circle cx="10.5" cy="10.5" r="7.3" /><path d="m16 16 5 5M10.5 7v4" />
  <circle cx="10.5" cy="14" r="1.1" fill="currentColor" stroke="none" />
</>);

export const Run = glyph("run", <>
  <path d="M2.5 12h4l3.5-8 4 16 3.5-8h4" />
</>);

export const Report = glyph("report", <>
  <path d="M5 5a2 2 0 0 1 2-2h6l6 6v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2ZM13 3v6h6M9 13h6m-6 4h4" />
</>);

export const Audit = glyph("audit", <>
  <rect x="3" y="4.5" width="18" height="15" rx="3" fill="currentColor" fillOpacity=".12" />
  <path d="M6.5 12h2.8l1.7-3.5 2 7 1.7-3.5h2.8" />
</>);
