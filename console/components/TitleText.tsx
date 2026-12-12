// An event title ("M7.1 Searles Valley, CA · 2019-07-06", "M7.6 Kirakira, Solomon Islands · site Oakland · 2014-04-12")
// that breaks only between its " · " segments (UI review 3, M6): each segment after the first is kept whole and carries
// its separator, so a wrapped line starts with "· " instead of the line before ending on a dangling one. The first
// segment (magnitude and place) may wrap inside if a column is narrower than it.
import { Fragment } from "react";

export function TitleText({ text }: { text: string }) {
  const [first, ...rest] = text.split(" · ");
  if (rest.length === 0) return <>{text}</>;
  return (
    <>
      {first}
      {rest.map((s, i) => (
        <Fragment key={i}>
          {" "}
          <span className="whitespace-nowrap">· {s}</span>
        </Fragment>
      ))}
    </>
  );
}
