// An event title ("M7.1 Searles Valley, CA · 2019-07-06", "M7.6 Kirakira, Solomon Islands · site Oakland · 2014-04-12")
// that breaks only between its " · " segments (UI review 3, M6), with the separator at the END of a line (UI review 5,
// #31: a wrapped line never starts with "· 2019-07-06"). Each segment after the first is kept whole; the separator is
// glued to the word before it (the first segment's last word, or the previous whole segment). The first segment
// (magnitude and place) may wrap inside if a column is narrower than it.
import { Fragment, type ReactNode } from "react";

/** `after`: a last segment in its own style ("site Ridgecrest" in ink-2), joined by the same line-end separator. */
export function TitleText({ text, after }: { text: string; after?: ReactNode }) {
  const [first, ...rest] = text.split(" · ");
  if (rest.length === 0 && after === undefined) return <>{text}</>;
  const sep = (last: boolean) => (last && after === undefined ? "" : " ·");
  const cut = first.lastIndexOf(" ");
  const head = cut >= 0 ? first.slice(0, cut + 1) : "";
  const tail = cut >= 0 ? first.slice(cut + 1) : first;
  return (
    <>
      {head}
      <span className="whitespace-nowrap">{tail}{sep(rest.length === 0)}</span>
      {rest.map((s, i) => (
        <Fragment key={i}>
          {" "}
          <span className="whitespace-nowrap">{s}{sep(i === rest.length - 1)}</span>
        </Fragment>
      ))}
      {after !== undefined && <>{" "}<span className="whitespace-nowrap">{after}</span></>}
    </>
  );
}
