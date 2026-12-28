import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const appCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

// jsdom does not evaluate media queries, so flatten the stylesheet for a given width.
function cssForWidth(width: number): string {
  let output = "";
  let cursor = 0;
  const media = /@media\s*([^{]+)\{/g;
  let match: RegExpExecArray | null;
  while ((match = media.exec(appCss))) {
    if (match.index < cursor) continue;
    output += appCss.slice(cursor, match.index);
    const start = media.lastIndex;
    let depth = 1;
    let end = start;
    while (end < appCss.length && depth > 0) {
      if (appCss[end] === "{") depth++;
      if (appCss[end] === "}") depth--;
      end++;
    }
    const query = match[1]!.trim();
    const max = query.match(/^\(max-width:\s*(\d+)px\)$/);
    const min = query.match(/^\(min-width:\s*(\d+)px\)$/);
    if ((max && width <= Number(max[1])) || (min && width >= Number(min[1]))) {
      output += appCss.slice(start, end - 1);
    }
    cursor = end;
    media.lastIndex = end;
  }
  return output + appCss.slice(cursor);
}

const pill = (id: string) =>
  '<div class="search-pill"><input id="' + id + '" class="search-pill-input" type="text" /></div>';

describe("search pill and mobile form control cascade", () => {
  afterEach(() => {
    document.head.querySelectorAll("style[data-cascade-test]").forEach((node) => node.remove());
    document.body.innerHTML = "";
  });

  for (const theme of ["light", "dark"]) {
    for (const width of [390, 767, 768, 1440]) {
      it("keeps search inputs borderless and mobile controls at 16px (" + theme + ", " + width + "px)", () => {
        document.documentElement.dataset.theme = theme;
        const style = document.createElement("style");
        style.dataset.cascadeTest = "";
        style.textContent = cssForWidth(width).replace(/@import[^;]+;/g, "");
        document.head.appendChild(style);
        document.body.innerHTML =
          '<div class="sidebar-search">' + pill("chats") + "</div>" +
          '<section class="stage-stack"><section class="card stack wallet-discovery"><form class="wallet-search">' +
          pill("wallets") + "</form></section></section>" +
          '<div class="card">' + pill("card") + "</div>" +
          '<div class="stack">' + pill("stack") + "</div>" +
          '<div class="stage-stack">' + pill("stage") + "</div>" +
          '<div class="row">' + pill("row") + "</div>" +
          '<div class="field">' + pill("field") + "</div>" +
          pill("plain") +
          '<div class="card stack"><form><input id="ordinary" /><textarea></textarea><select></select></form></div>' +
          '<input class="thread-search" /><input class="composer-input" />' +
          '<div class="group-field"><textarea></textarea></div>';

        const searches = [...document.querySelectorAll<HTMLInputElement>(".search-pill input")];
        expect(searches).toHaveLength(8);
        for (const input of searches) {
          for (const focused of [false, true]) {
            if (focused) input.focus();
            else input.blur();
            const computed = getComputedStyle(input);
            for (const side of ["top", "right", "bottom", "left"]) {
              expect(["0", "0px"]).toContain(computed.getPropertyValue("border-" + side + "-width"));
              expect(computed.getPropertyValue("border-" + side + "-style")).toBe("none");
            }
            expect(["transparent", "rgba(0, 0, 0, 0)"]).toContain(computed.backgroundColor);
            expect(computed.boxShadow).toBe("none");
            expect(computed.outlineStyle).toBe("none");
            expect(["0", "0px"]).toContain(computed.borderRadius);
            expect(computed.height).toBe("44px");
            expect(computed.fontSize).toBe(width < 768 ? "16px" : "15px");
          }
        }

        const ordinary = getComputedStyle(document.getElementById("ordinary")!);
        expect(ordinary.borderRadius).toBe("23px");
        expect(ordinary.height).toBe("46px");

        if (width < 768) {
          for (const control of document.querySelectorAll("input, textarea, select")) {
            expect(getComputedStyle(control).fontSize).toBe("16px");
          }
        }
      });
    }
  }
});
