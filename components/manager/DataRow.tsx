import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";

// Componentized .mgrtable/.mgrrow — real CSS unchanged. Row *content* stays
// exactly what each page already renders (avatars, chips, meta text); this
// only centralizes the outer element choice (real usages found: Link,
// button, label wrapping a real checkbox, and static div) and the
// highlight-the-current-user background that LeagueOverview/LeagueStandings
// both hand-rolled identically before this existed.
export function DataTable({ children }: { children: ReactNode }) {
  return <div className="mgrtable">{children}</div>;
}

const HIGHLIGHT_STYLE = { background: "color-mix(in srgb, var(--amber) 10%, transparent)" };

type TableRowBase = { highlight?: boolean; style?: CSSProperties; children: ReactNode };
type TableRowProps =
  | (TableRowBase & { as: "link"; href: string })
  | (TableRowBase & { as: "external"; href: string; title?: string })
  | (TableRowBase & { as: "button"; onClick: () => void })
  | (TableRowBase & { as: "label" })
  | (TableRowBase & { as?: "static" });

export function TableRow(props: TableRowProps) {
  const style = props.highlight ? { ...HIGHLIGHT_STYLE, ...props.style } : props.style;

  if (props.as === "link") {
    return (
      <Link href={props.href} className="mgrrow" style={style}>
        {props.children}
      </Link>
    );
  }
  if (props.as === "external") {
    // Opens outside Fantis (e.g. the league on Sleeper) in a new tab.
    return (
      <a href={props.href} target="_blank" rel="noopener noreferrer" className="mgrrow" style={style} title={props.title}>
        {props.children}
      </a>
    );
  }
  if (props.as === "button") {
    return (
      <button type="button" className="mgrrow" onClick={props.onClick} style={style}>
        {props.children}
      </button>
    );
  }
  if (props.as === "label") {
    return (
      <label className="mgrrow" style={style}>
        {props.children}
      </label>
    );
  }
  return (
    <div className="mgrrow static" style={style}>
      {props.children}
    </div>
  );
}

// Real column-header row (2026-08b UI reset) — .mgrrow.head, no hover/
// click affordance, small uppercase muted labels. Children are typically
// plain <span>s matching the data row's own column widths/flex slots.
export function TableHeaderRow({ children }: { children: ReactNode }) {
  return <div className="mgrrow head static">{children}</div>;
}

// Placeholder rows matching .mgrrow's real dimensions (avatar + one line),
// shown while a client fetch (usePlayerMap, etc.) is in flight so layout
// doesn't jump once the real content arrives.
export function TableRowSkeleton({ count = 3 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div className="mgrrow mgrskel static" key={i}>
          <span className="mgrskelavatar" />
          <span className="mgrskelline" style={{ flex: 1 }} />
        </div>
      ))}
    </>
  );
}
