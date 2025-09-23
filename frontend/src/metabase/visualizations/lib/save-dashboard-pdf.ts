import Color from "color";
import { t } from "ttag";

import { isStorybookActive } from "metabase/env";
import { getCspNonce } from "metabase/utils/csp";
import { openImageBlobOnStorybook } from "metabase/utils/loki-utils";
import type { Dashboard } from "metabase-types/api";

import {
  createBrandingElement,
  getBrandingConfig,
  getBrandingSize,
} from "./exports-branding-utils";
import {
  fixParameterLegendOffsetForExport,
  resolveSvgVarPaint,
  restoreNestedSvgOverflow,
} from "./image-exports";
import { SAVING_DOM_IMAGE_CLASS } from "./save-chart-image";

// DOM ids on exportable nodes so the PDF exporter and downloads thunk can find them
export const DASHBOARD_PDF_EXPORT_ROOT_ID =
  "Dashboard-Parameters-And-Cards-Container";
export const DASHBOARD_HEADER_PARAMETERS_PDF_EXPORT_NODE_ID =
  "Dashboard-Parameters-Content";

interface DashCardBounds {
  top: number;
  bottom: number;
  height: number;
  allowedBreaks: Set<number>;
}

const getSortedDashCardBounds = (node: HTMLElement): DashCardBounds[] => {
  const dashCards = Array.from(node.querySelectorAll("[data-dashcard-key]"));
  const parentOffset = node.getBoundingClientRect().top;

  return dashCards
    .map((card) => {
      const rect = card.getBoundingClientRect();

      // Table cards allow having page breaks
      const allowedBreaks = new Set(
        Array.from(card.querySelectorAll("[data-allow-page-break-after]"))
          .map((el) => el.getBoundingClientRect().bottom - parentOffset)
          .filter(isFinite),
      );

      return {
        top: Math.round(rect.top - parentOffset),
        bottom: Math.round(rect.bottom - parentOffset),
        height: Math.round(rect.height),
        allowedBreaks,
      };
    })
    .sort((a, b) => a.top - b.top);
};

export const findPageBreakCandidates = (
  cards: DashCardBounds[],
  offset = 0,
): number[] => {
  if (cards.length === 0) {
    return [];
  }

  const maxBottom = Math.max(...cards.map((card) => card.bottom));

  const possibleBreaks = new Set(
    cards
      .filter((card) => card.bottom < maxBottom)
      .flatMap((card) => [card.bottom, ...card.allowedBreaks]),
  );

  for (const card of cards) {
    for (const breakCandidate of Array.from(possibleBreaks)) {
      const isWithinDashcard =
        breakCandidate > card.top && breakCandidate < card.bottom;
      const isAllowedBreak = card.allowedBreaks.has(breakCandidate);

      if (isWithinDashcard && !isAllowedBreak) {
        possibleBreaks.delete(breakCandidate);
      }
    }
  }

  const sortedBreaks = Array.from(possibleBreaks).sort((a, b) => a - b);
  return sortedBreaks.map((pageBreak) => pageBreak + offset);
};

export const getPageBreaks = (
  sortedCards: DashCardBounds[],
  optimalPageHeight: number, // in BRON-ruimte (CSS px)
  totalHeight: number,       // in BRON-ruimte (CSS px)
  minPageHeight: number,     // in BRON-ruimte (CSS px)
  offset = 0,                // in BRON-ruimte (CSS px)
): number[] => {
  if (sortedCards.length === 0) return [];

  const pageBreakCandidates = findPageBreakCandidates(sortedCards, offset);
  const needPagination = totalHeight > optimalPageHeight;

  // Alles past op één pagina → geen breaks nodig
  if (!needPagination) return [];

  // === Fallback #1: geen kandidaten? Maak synthetische breaks. ===
  if (pageBreakCandidates.length === 0) {
    const breaks: number[] = [];
    let pos = offset + Math.max(minPageHeight, optimalPageHeight);
    // knip op nette A4-hoogte tot we door de content heen zijn
    while (pos < totalHeight) {
      breaks.push(pos);
      pos += optimalPageHeight;
    }
    // zorg dat we niet per ongeluk exact op totalHeight eindigen
    return breaks.filter((b) => b > offset && b < totalHeight - 1);
  }

  // === Bestaande 'smart' selectie ===
  const result: number[] = [];
  let currentPageStart = 0;
  let candidateIndex = 0;

  while (currentPageStart < totalHeight) {
    const targetBreakPoint = currentPageStart + optimalPageHeight;

    // sla kandidaten over die te dicht bij de paginastart zitten
    while (
      candidateIndex < pageBreakCandidates.length &&
      pageBreakCandidates[candidateIndex] <= currentPageStart + minPageHeight
    ) {
      candidateIndex++;
    }

    if (candidateIndex >= pageBreakCandidates.length) break;

    let bestBreak = pageBreakCandidates[candidateIndex];

    if (candidateIndex + 1 < pageBreakCandidates.length) {
      const nextBreak = pageBreakCandidates[candidateIndex + 1];
      const currentDiff = Math.abs(targetBreakPoint - bestBreak);
      const nextDiff = Math.abs(targetBreakPoint - nextBreak);
      if (nextDiff < currentDiff) {
        bestBreak = nextBreak;
        candidateIndex++;
      }
    }

    if (bestBreak >= totalHeight - 1) break; // geen zin om op of voorbij het eind te breken

    result.push(bestBreak);
    currentPageStart = bestBreak;
  }

  // === Fallback #2: nog steeds geen breaks maar wél nodig → synthetisch ===
  if (result.length === 0) {
    const breaks: number[] = [];
    let pos = offset + Math.max(minPageHeight, optimalPageHeight);
    while (pos < totalHeight) {
      breaks.push(pos);
      pos += optimalPageHeight;
    }
    return breaks.filter((b) => b > offset && b < totalHeight - 1);
  }

  return result;
};

const createHeaderElement = (dashboardName: string, marginBottom: number) => {
  const header = document.createElement("div");
  header.style.cssText = `
    font-family: "Lato", sans-serif;
    font-size: 24px;
    font-weight: 700;
    color: var(--mb-color-text-primary);
    border-bottom: 1px solid var(--mb-color-border-neutral);
    padding: 24px 16px 16px 16px;
    margin-bottom: ${marginBottom}px;
  `;
  header.textContent = dashboardName;
  return header;
};

const HEADER_MARGIN_BOTTOM = 12;
const PARAMETERS_MARGIN_BOTTOM = 12;
const PAGE_PADDING = 16;

interface SavePdfProps {
  fileName: string;
  selector: string;
  parametersNodeSelector: string;
  dashboardName: string;
  includeBranding: boolean;
}

async function isValidColor(str: string) {
  const { default: jspdf } = await import("jspdf");
  const pdf = new jspdf();
  try {
    pdf.setFillColor(str);
    return true;
  } catch {
    console.warn(`Unsupported color string: "${str}"`);
    return false;
  }
}

export const saveDashboardPdf = async ({
  fileName,
  selector,
  parametersNodeSelector,
  dashboardName,
  includeBranding,
}: SavePdfProps) => {
  const dashboardRoot = document.querySelector(selector);
  const gridNode = dashboardRoot?.querySelector(".react-grid-layout");

  if (!gridNode || !(gridNode instanceof HTMLElement)) {
    console.warn("No dashboard content found", selector);
    return;
  }

  const cardsBounds = getSortedDashCardBounds(gridNode);

  const pdfHeader = createHeaderElement(dashboardName, HEADER_MARGIN_BOTTOM);
  const parametersNode = dashboardRoot
    ?.querySelector(parametersNodeSelector)
    ?.cloneNode(true);

  let parametersHeight = 0;
  if (parametersNode instanceof HTMLElement) {
    gridNode.append(parametersNode);
    parametersNode.style.cssText = `margin-bottom: ${PARAMETERS_MARGIN_BOTTOM}px`;
    parametersHeight =
      parametersNode.getBoundingClientRect().height + PARAMETERS_MARGIN_BOTTOM;
    gridNode.removeChild(parametersNode);
  }

  gridNode.appendChild(pdfHeader);
  const headerHeight =
    pdfHeader.getBoundingClientRect().height + HEADER_MARGIN_BOTTOM;
  gridNode.removeChild(pdfHeader);

  const contentWidth = gridNode.offsetWidth;

  // Breedte die we renderen in het PDF (A4 portrait). Wil je landscape? Verwissel de rule hieronder.
  const pdfOrientation: "portrait" | "landscape" = "portrait";

  // Hoogte van branding/header/parameters die bovenin je canvas staan (in BRON-pixels)
  const size = getBrandingSize(contentWidth + PAGE_PADDING * 2);
  const brandingHeight = getBrandingConfig(size).h;
  const verticalOffset =
    headerHeight + parametersHeight + (includeBranding ? brandingHeight : 0);

  const contentHeight = gridNode.offsetHeight + verticalOffset;

  const rawBackgroundColor = getComputedStyle(document.documentElement)
    .getPropertyValue("--mb-color-bg-dashboard")
    .trim();
  let backgroundColor =
    rawBackgroundColor === "transparent"
      ? "transparent"
      : Color(rawBackgroundColor).hex();

  if (!(await isValidColor(backgroundColor))) {
    backgroundColor = "white"; // Fallback to white if the color is invalid
  }

  const { default: html2canvas } = await import("html2canvas-pro");
  const image = await html2canvas(gridNode, {
    height: contentHeight,
    width: contentWidth,
    useCORS: true,
    backgroundColor,
    // Render at least 2x to compensate for compression when scaled down to A4
    scale: Math.max(2, window.devicePixelRatio || 1),
    // We have patched html2canvas so that we can use our Nonce token. Without the patch, it complains
    // that the token is not long enough
    cspNonce: getCspNonce(),
    onclone: (_doc: Document, node: HTMLElement) => {
      node.classList.add(SAVING_DOM_IMAGE_CLASS);
      node.style.height = `${contentHeight}px`;
      node.style.backgroundColor = backgroundColor;

      const dashboardCards = node.querySelectorAll("[data-dashcard-key]");
      dashboardCards.forEach((card) => {
        if (card instanceof HTMLElement) {
          card.style.backgroundColor = backgroundColor;
          card.style.boxShadow = "none";
          card.style.border = "1px solid var(--mb-color-border-neutral)";
        }
      });

      if (parametersNode instanceof HTMLElement) {
        fixParameterLegendOffsetForExport(parametersNode);
        node.insertBefore(parametersNode, node.firstChild);
      }
      node.insertBefore(pdfHeader, node.firstChild);

      if (includeBranding) {
        const branding = createBrandingElement(size);
        node.insertBefore(branding, node.firstChild);
      }

      resolveSvgVarPaint(node);
      restoreNestedSvgOverflow(node);
    },
  });

  // For Storybook/Loki visual testing, display the canvas as an image and skip PDF generation
  if (isStorybookActive) {
    const blob = await new Promise<Blob | null>((resolve) =>
      image.toBlob(resolve, "image/png"),
    );
    if (blob) {
      openImageBlobOnStorybook({ canvas: image, blob });
    }
    return;
  }

  const { default: jspdf } = await import("jspdf");

  // éénmalig vóór de loop (stel 1x provisoir een pagina toe om maten te lezen)
  const probe = new jspdf({ unit: "px", format: "a4", orientation: "portrait", hotfixes: ["px_scaling"], compress: true });
  // optioneel: probe.deletePage(1) als je hem niet wilt gebruiken
  const pageW = probe.internal.pageSize.getWidth();
  const pageH = probe.internal.pageSize.getHeight();
  const innerW = pageW - PAGE_PADDING * 2;
  const innerH = pageH - PAGE_PADDING * 2;
  const scaleToFit = innerW / contentWidth;

  // Zoveel BRON-hoogte past er op één A4-pagina na schalen:
  const optimalSourceHeightPerPage = innerH / scaleToFit;
  // Hou een redelijk minimum aan (voorkomt minuscule pagina’s)
  const minSourceHeightPerPage = Math.max(200, optimalSourceHeightPerPage * 0.4);

  const pageBreaks = getPageBreaks(
    cardsBounds,
    Math.round(optimalSourceHeightPerPage - PAGE_PADDING * 0), // geen extra marge in bron-ruimte
    contentHeight,
    Math.round(minSourceHeightPerPage),
    verticalOffset,
  );

  console.debug("totalHeight", contentHeight);
  console.debug("optimalSourceHeightPerPage", optimalSourceHeightPerPage);
  console.debug("pageBreaks", pageBreaks);

  const pdf = new jspdf({
    unit: "px",
    hotfixes: ["px_scaling"],
    format: "a4",
    orientation: pdfOrientation,
    compress: true,
  });

  // Weg met de lege startpagina
  pdf.deletePage(1);

  const scale = image.width / contentWidth; // effectieve html2canvas schaal tov CSS px

  // Pagina-einden in bron-ruimte
  const pageEnds = [...pageBreaks, contentHeight];
  let prevBreak = 0;

  pageEnds.forEach((pageBreak, index) => {
    const isFirstPage = index === 0;
    const isLastPage = index === pageEnds.length - 1;

    // Voor laatste pagina hoeven we niet op te vullen; we gebruiken altijd vaste A4
    pdf.addPage();

    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();

    // Marges
    const pdfMargin = PAGE_PADDING;
    const innerW = pageW - pdfMargin * 2;
    const innerH = pageH - pdfMargin * 2;

    // (Her)bereken schaal o.b.v. de echte pagina-binnenbreedte
    const scaleToFit = innerW / contentWidth;

    // ... achtergrond vullen met de échte pageW/pageH
    pdf.setFillColor(backgroundColor);
    pdf.rect(0, 0, pageW, pageH, "F");

    // Snij de bron-canvas (zoals je al doet)
    const sourceSliceHeight = pageBreak - prevBreak;
    const destSliceHeight = sourceSliceHeight * scaleToFit;

    // Tussen-canvas tekenen (zoals je al deed)
    const pageCanvas = document.createElement("canvas");
    pageCanvas.width = contentWidth * scale;       // scale = html2canvas-schaal
    pageCanvas.height = sourceSliceHeight * scale;
    const ctx = pageCanvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(
        image,
        0,
        prevBreak * scale,
        contentWidth * scale,
        sourceSliceHeight * scale,
        0,
        0,
        contentWidth * scale,
        sourceSliceHeight * scale,
      );

      // Belangrijk: gebruik innerW en destSliceHeight die bij de ÉCHTE pagina horen
      pdf.addImage(
        pageCanvas,
        "JPEG",
        pdfMargin,
        pdfMargin,
        innerW,
        destSliceHeight,
        undefined,
        "FAST",
      );

      if (isFirstPage && includeBranding) {
        pdf.link(pdfMargin, pdfMargin, innerW, brandingHeight * scaleToFit, {
          url: "https://www.metabase.com?utm_source=product&utm_medium=export&utm_campaign=exports_branding&utm_content=pdf_export",
        });
      }
    }

    pageCanvas.width = 0;
    pageCanvas.height = 0;

    prevBreak = pageBreak;
  });

  image.width = 0;
  image.height = 0;

  pdf.save(fileName);
};

export const getExportTabAsPdfButtonText = (tabs: Dashboard["tabs"]) => {
  return Array.isArray(tabs) && tabs.length > 1
    ? t`Export tab as PDF`
    : t`Export as PDF`;
};
