// 1200x630 PNG score card: the user's computer with its scores, to copy or save.
// Privacy rule: contains only scores, CPU, GPU, RAM and app name — never
// user name or computer name.
import logoUrl from "../../src-tauri/icons/64x64.png";
import { saveCard, type ScanReport } from "../api";
import { t } from "../i18n";
import { pcPicture } from "./pc";

const W = 1200;
const H = 630;
const PC_W = 600;
const LEFT = 690; // where the text column starts
const TEXT_W = W - LEFT - 64;

function truncate(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}...`).width > maxW) {
    s = s.slice(0, -1);
  }
  return `${s}...`;
}

async function scoreCard(report: ScanReport): Promise<Blob> {
  const logo = new Image();
  logo.src = logoUrl;
  await logo.decode();
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas unavailable");
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue(`--${name}`).trim();
  const write = (text: string, x: number, y: number, weight: number, size: number, ink: string) => {
    ctx.font = `${weight} ${size}px Figtree, system-ui, sans-serif`;
    ctx.fillStyle = color(ink);
    ctx.fillText(text, x, y);
    return ctx.measureText(text).width;
  };

  ctx.fillStyle = color("base");
  ctx.fillRect(0, 0, W, H);

  const pc = pcPicture(PC_W);
  const pcY = (H - pc.image.height) / 2 + 14;
  ctx.drawImage(pc.image, 40, pcY);
  const midX = 40 + PC_W / 2;
  const midY = pcY + pc.screenMiddle * pc.image.height;
  ctx.textAlign = "center";
  // The number stands on moving water, light or dark.
  ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
  ctx.shadowBlur = 18;
  if (report.health === null) {
    write(t("scan.unmeasured"), midX, midY, 800, 34, "txt");
  } else {
    write(String(report.health), midX, midY + 26, 900, 112, "txt");
  }
  write(t("scan.healthLabel"), midX, midY + 66, 700, 26, "txt");
  ctx.shadowBlur = 0;
  ctx.shadowColor = "transparent";
  ctx.textAlign = "left";

  ctx.drawImage(logo, 56, 48, 32, 32);
  write(t("scan.cardTitle"), 100, 73, 800, 26, "txt");

  write(t("scan.powerLabel"), LEFT, 150, 700, 26, "mut");
  if (report.power === null) {
    write(t("scan.unmeasured"), LEFT, 210, 800, 42, "txt");
  } else {
    const w = write(String(report.power), LEFT, 250, 900, 112, "gold");
    write("/ 100", LEFT + w + 14, 250, 600, 30, "mut");
  }

  // One line: the graphics card, not the chip inside the processor.
  const { gpus } = report.hardware;
  const gpu = gpus.find((g) => !/^intel/i.test(g)) ?? gpus[0] ?? t("scan.gpuUnknown");
  const specs = [
    [t("scan.cardCpu"), report.hardware.cpu || t("scan.gpuUnknown")],
    [t("scan.cardGpu"), gpu],
    [t("scan.cardRam"), `${report.hardware.ram_gb} GB`],
  ];
  specs.forEach(([name, value], i) => {
    const y = 340 + i * 80;
    write(name, LEFT, y, 600, 19, "mut");
    ctx.font = "700 23px Figtree, system-ui, sans-serif";
    write(truncate(ctx, value, TEXT_W), LEFT, y + 32, 700, 23, "txt");
  });

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("PNG export failed");
  return blob;
}

export async function copyScoreCard(report: ScanReport): Promise<void> {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    throw new Error("Clipboard image API unavailable");
  }
  await navigator.clipboard.write([new ClipboardItem({ "image/png": await scoreCard(report) })]);
}

/** Saves the card into the Pictures folder and shows it there. */
export async function saveScoreCard(report: ScanReport): Promise<void> {
  await saveCard(await (await scoreCard(report)).arrayBuffer());
}
