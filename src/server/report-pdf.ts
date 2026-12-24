/**
 * src/server/report-pdf.ts
 *
 * 服务端 PDF 渲染：使用本机 Chromium / Chrome（playwright-core，不下载浏览器）把报告 HTML 渲染为 A4 PDF。
 * - 可执行文件解析顺序：显式参数 → QUALISLEUTH_CHROME_PATH / CHROME_PATH → 常见安装路径；
 * - 草稿水印 / 页眉页脚由 HTML 自身 + print CSS 负责，PDF 保留背景色（草稿橙色水印横幅与斜向水印）；
 * - 找不到浏览器时抛 PdfRendererUnavailableError（API 返回 503 PDF_RENDERER_UNAVAILABLE），HTML / MD / JSON 导出不受影响。
 */
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';

export class PdfRendererUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfRendererUnavailableError';
  }
}

export class PdfRenderFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfRenderFailedError';
  }
}

export interface RenderPdfOptions {
  chromePath?: string;
  timeoutMs?: number;
}

export function resolveChromeExecutable(explicit?: string): string | null {
  const candidates: string[] = [];
  if (explicit?.trim()) candidates.push(explicit.trim());
  if (process.env.QUALISLEUTH_CHROME_PATH?.trim()) candidates.push(process.env.QUALISLEUTH_CHROME_PATH.trim());
  if (process.env.CHROME_PATH?.trim()) candidates.push(process.env.CHROME_PATH.trim());
  candidates.push(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  );
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/** 把独立 HTML 报告渲染成 A4 PDF（含页脚页码）。 */
export async function renderHtmlToPdf(html: string, options: RenderPdfOptions = {}): Promise<Buffer> {
  const executablePath = resolveChromeExecutable(options.chromePath);
  if (!executablePath) {
    throw new PdfRendererUnavailableError(
      '未找到 Chromium / Chrome 可执行文件；请设置 QUALISLEUTH_CHROME_PATH 或在运行环境安装 Chromium 以启用服务端 PDF 导出（HTML / Markdown / JSON 导出仍可用）。',
    );
  }
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 20_000;
  let browser;
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      timeout: timeoutMs,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
  } catch (error) {
    throw new PdfRenderFailedError(
      `启动浏览器进行 PDF 渲染失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(timeoutMs);
    await page.setContent(html, { waitUntil: 'load', timeout: timeoutMs });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate:
        '<div style="width:100%;font-size:8px;color:#7b8ba6;padding:0 14mm;display:flex;justify-content:space-between;font-family:Segoe UI,Arial,sans-serif;"><span>QualiSleuth · 8D 报告</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>',
      margin: { top: '16mm', bottom: '16mm', left: '12mm', right: '12mm' },
    });
    return Buffer.from(pdf);
  } catch (error) {
    throw new PdfRenderFailedError(
      `PDF 渲染失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await browser.close().catch(() => undefined);
  }
}
