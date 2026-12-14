// UI review 3, M6: titles broke inside a value ("2014-04-" / "12", "site" / "Oakland") and left a dangling "·".
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { TitleText } from "../TitleText";

describe("TitleText", () => {
  it("keeps every segment after the first whole, and ends a wrapped line with its separator (UI review 5, #31)", () => {
    const { container } = render(<p><TitleText text="M7.6 Kirakira, Solomon Islands · site Oakland · 2014-04-12" /></p>);
    const p = container.querySelector("p")!;
    expect(p.textContent).toBe("M7.6 Kirakira, Solomon Islands · site Oakland · 2014-04-12");
    const kept = [...p.querySelectorAll("span.whitespace-nowrap")].map((s) => s.textContent);
    expect(kept).toEqual(["Islands ·", "site Oakland ·", "2014-04-12"]);
  });
  it("leaves a title without separators as it is", () => {
    const { container } = render(<p><TitleText text="glitch-spike-01" /></p>);
    expect(container.querySelector("p")!.innerHTML).toBe("glitch-spike-01");
  });
});
