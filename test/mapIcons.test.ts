import { icons, type LucideIcon } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import * as mapIcons from "../src/web/shared/ui/mapIcons.tsx";

const lucide = new Map<string, LucideIcon>(Object.entries(icons));

/** The path data of each shape an icon draws, with rectangles and circles written out as paths. */
function shapesOf(icon: LucideIcon): string[] {
  const markup = renderToStaticMarkup(createElement(icon));
  return [...markup.matchAll(/<(path|rect|circle) ([^>]*)>/g)].map(([, tag, attributes = ""]) => {
    const text = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1] ?? "";
    const size = (name: string) => Number(text(name));
    if (tag === "circle") {
      const r = size("r");
      const turn = `${r} ${r} 0 1 0`;
      return `M${size("cx") - r} ${size("cy")}a${turn} ${2 * r} 0 ${turn}-${2 * r} 0z`;
    }
    if (tag === "rect") {
      const r = size("rx");
      const [w, h] = [size("width") - 2 * r, size("height") - 2 * r];
      const turn = `a${r} ${r} 0 0 1`;
      return `M${size("x") + r} ${size("y")}h${w}${turn} ${r} ${r}v${h}${turn}-${r} ${r}h-${w}${turn}-${r}-${r}v-${h}${turn} ${r}-${r}z`;
    }
    // A path may open with a relative `m`, which starts from zero only while it stands alone.
    return text("d").replace(/^m([\d.]+) ([\d.]+) ?/, "M$1 $2l");
  });
}

it.each(Object.entries(mapIcons))("draws %s as Lucide does, in one path", (name, icon) => {
  const original = lucide.get(name);
  if (!original) throw new Error(`Lucide has no ${name}`);
  expect(shapesOf(icon)).toEqual([shapesOf(original).join("")]);
});
