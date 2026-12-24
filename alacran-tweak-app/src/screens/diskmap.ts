// Disk haritası: which folders and games take the most space. Never deletes anything.
import { listDrives, mapDisk, revealPath, type DiskMap, type Drive, type MapNode } from "../api";
import { errorText } from "../apply";
import { progressBar } from "../components/progress";
import { toast } from "../components/toast";
import { catalogViews, lockWhileBusy, pageJob, stopJob } from "../data";
import { button, h, ic, reducedMotion } from "../dom";
import { getLang, t } from "../i18n";
import { DISK_KINDS, diskKind, formatSize, squarify, type DiskKind } from "../logic";
import { pageHead, withSidebar } from "./layout";

/** The last map stays until another drive is read or the program closes. */
let last: { drive: Drive; map: DiskMap } | null = null;

// Drawing size of the map; the page scales it by percent.
const W = 1000;
const H = 480;

const size = (bytes: number) => formatSize(bytes, getLang());

function reveal(path: string): void {
  revealPath(path).catch((e) => toast(errorText(e), "err"));
}

function mapView(drive: Drive, map: DiskMap): HTMLElement {
  const host = h("div", "job-page");
  /** Folders from the root down to the one on screen. */
  let trail: MapNode[] = [map.root];
  const pathTo = (nodes: MapNode[]) =>
    nodes.length ? [drive.letter, ...nodes.map((n) => n.name)].join("\\") : `${drive.letter}\\`;

  const games = map.games.map((g) => g.path.split("\\").slice(1));

  /** Opens a folder: its box grows into the whole map, or the map shrinks back into its box. */
  const move = (next: MapNode[], from?: HTMLElement) => {
    const old = host.querySelector<HTMLElement>(".map-layer");
    const child = trail[next.length];
    trail = next;
    paint();
    const stage = host.querySelector<HTMLElement>(".map");
    const layer = host.querySelector<HTMLElement>(".map-layer");
    (host.querySelector<HTMLElement>(".map .tile") ?? host).focus({ preventScroll: true });
    if (!old || !stage || !layer || reducedMotion()) return;
    const box = from ?? layer.querySelector<HTMLElement>(`[data-name="${CSS.escape(child?.name ?? "")}"]`);
    if (!box) return;
    const [x, y, w, d] = [box.style.left, box.style.top, box.style.width, box.style.height].map(parseFloat);
    if (!w || !d) return;
    const small = `translate(${x}%, ${y}%) scale(${w / 100}, ${d / 100})`;
    const big = `scale(${100 / w}, ${100 / d}) translate(${-x}%, ${-y}%)`;
    const timing = { duration: 340, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
    old.inert = true;
    old.setAttribute("aria-hidden", "true");
    if (from) stage.prepend(old);
    else stage.append(old);
    // The smaller picture lies on top and fades; the other one only moves.
    layer.animate(from ? [{ transform: small, opacity: 0 }, { opacity: 1, offset: 0.4 }, { transform: "none" }] : [{ transform: big }, { transform: "none" }], timing);
    const leaving = old.animate(from ? [{ transform: "none" }, { transform: big }] : [{ transform: "none", opacity: 1 }, { opacity: 1, offset: 0.4 }, { transform: small, opacity: 0 }], timing);
    leaving.onfinish = leaving.oncancel = () => old.remove();
  };

  const paint = () => {
    const folder = trail[trail.length - 1];
    const below = trail.slice(1);
    const known = folder.children.reduce((sum, c) => sum + c.size, 0);
    // Everything too small to have its own box.
    const rest = Math.max(0, folder.size - known);
    const boxes = squarify([...folder.children.map((c) => c.size), ...(rest ? [rest] : [])], W, H);
    const crumbs = trail.map((n, i) => {
      const label = i ? n.name : `${drive.letter}\\`;
      if (i === trail.length - 1) return h("b", "", label);
      return button("link", label, () => {
        move(trail.slice(0, i + 1));
      });
    });
    const kinds = new Set<DiskKind>();
    const tiles = boxes.map((r, i) => {
      const node = folder.children[i] as MapNode | undefined;
      const name = node?.name ?? t("disk.rest");
      const bytes = node?.size ?? rest;
      const text = r.w > 90 && r.h > 40 ? [h("b", "", name), h("span", "num", size(bytes))] : [];
      const tile: HTMLElement = node
        ? button(node.children.length ? "tile" : "tile leaf", text, () => {
            if (node.children.length) {
              move([...trail, node], tile);
            } else reveal(pathTo([...below, node]));
          })
        : h("div", "tile rest", ...text);
      tile.title = `${name}, ${size(bytes)}`;
      if (node) {
        const kind = diskKind(node, [...below, node].map((n) => n.name), games);
        kinds.add(kind);
        tile.classList.add(`kind-${kind}`);
        tile.title += `, ${t(`disk.kind.${kind}`)}`;
        tile.dataset.name = node.name;
        tile.setAttribute("aria-label", tile.title);
      }
      // Big boxes glow, small ones fade into the background.
      if (node) tile.style.setProperty("--heat", String(Math.round(34 + 52 * Math.sqrt(bytes / folder.children[0].size))));
      Object.assign(tile.style, {
        left: `${(r.x / W) * 100}%`,
        top: `${(r.y / H) * 100}%`,
        width: `${(r.w / W) * 100}%`,
        height: `${(r.h / H) * 100}%`,
      });
      return tile;
    });
    host.replaceChildren(
      h(
        "div",
        "map-top",
        h("nav", "crumbs", ...crumbs),
        h("span", "num", t("disk.about", { size: size(folder.size) })),
        button("btn btn-ghost btn-sm", [ic("external"), t("disk.open")], () => reveal(pathTo(below))),
      ),
      h("div", "map", h("div", "map-layer", ...tiles)),
      h("p", "map-key", ...DISK_KINDS.filter((k) => kinds.has(k)).map((k) => h("span", `kind-${k}`, t(`disk.kind.${k}`)))),
      h("p", "fine", t("disk.mapHint")),
    );
  };
  paint();
  return host;
}

const fileRow = (name: string, path: string, bytes: number, age: string | null = null) =>
  h(
    "div",
    "tool",
    h("div", "tool-tx", h("b", "", name), h("p", "path selectable", path), age ? h("p", "num", age) : null),
    h("span", "reading num", size(bytes)),
    button("btn btn-ghost btn-sm", t("disk.open"), () => reveal(path)),
  );

function results(): HTMLElement[] {
  if (!last) return [];
  const { drive, map } = last;
  return [
    mapView(drive, map),
    ...(map.games.length
      ? [
          h("h3", "section-label", t("disk.games")),
          h(
            "div",
            "tool-list",
            ...map.games.map((g) => fileRow(g.name, g.path, g.size)),
          ),
        ]
      : []),
    h("h3", "section-label", t("disk.old")),
    ...(map.old.length
      ? [
          h("p", "fine", t(map.tracks_opening ? "disk.oldNote" : "disk.oldNoteChanged")),
          h(
            "div",
            "tool-list",
            ...map.old.map((f) =>
              fileRow(
                f.name,
                f.path,
                f.size,
                t(map.tracks_opening ? "disk.unopened" : "disk.unchanged", { count: Math.floor(f.days / 30) }),
              ),
            ),
          ),
        ]
      : [h("p", "", t("disk.noOld"))]),
    h(
      "p",
      "fine",
      t("disk.note") + (map.skipped ? ` ${t("disk.skipped", { count: map.skipped })}` : ""),
    ),
  ];
}

export async function renderDisk(el: HTMLElement): Promise<void> {
  const [views, drives] = await Promise.all([catalogViews(), listDrives()]);
  const main = withSidebar(el, views, "tools");
  const body = h("div", "job-page");

  const driveRow = (d: Drive) => {
    const used = d.total - d.free;
    const fill = h("span", "tube-fill");
    fill.style.width = `${(used / d.total) * 100}%`;
    return h(
      "div",
      "tool",
      h(
        "div",
        "tool-tx",
        h("b", "", t("disk.drive", { letter: d.letter })),
        h("p", "num", t("disk.free", { free: size(d.free), total: size(d.total) })),
        h("span", "tube", fill),
      ),
      lockWhileBusy(
        button(last ? "btn btn-ghost btn-sm" : "btn btn-primary btn-sm", t("disk.scan"), () => void run(d)),
      ),
    );
  };

  const show = (error: string | null = null) =>
    body.replaceChildren(
      h("div", "tool-list", ...drives.map(driveRow)),
      ...(error ? [h("p", "job-err", error)] : results()),
    );

  const run = async (drive: Drive) => {
    const barHost = h("div", "bar-host");
    const bar = progressBar(barHost, t("disk.scanning", { letter: drive.letter }));
    const found = h("p", "num", t("disk.scanning", { letter: drive.letter }));
    const used = Math.max(1, drive.total - drive.free);
    body.replaceChildren(
      h(
        "div",
        "job",
        found,
        barHost,
        button("btn btn-ghost", [ic("stop"), t("scan.stop")], () => void stopJob()),
      ),
    );
    try {
      const map = await pageJob<number, DiskMap>(
        body,
        (cb) => mapDisk(drive.letter, cb),
        (bytes) => {
          bar.set(Math.min(99, (bytes / used) * 100));
          found.textContent = t("disk.found", { size: size(bytes) });
        },
      );
      if (map) last = { drive, map };
      show();
      // Below the drive list a small window would cut the map in half.
      if (map) body.querySelector(".map-top")?.scrollIntoView({ block: "start" });
    } catch (e) {
      show(errorText(e));
    }
  };

  show();
  main.append(pageHead(t("disk.title"), t("disk.subtitle")), body);
}
