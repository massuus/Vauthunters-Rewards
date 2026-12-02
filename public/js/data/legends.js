export const LEGENDS = Object.freeze(['duckfromhell', 'KingoDogo', '20darkking']);

export function isLegend(name) {
  return LEGENDS.some(
    (legend) =>
      legend.toLowerCase() ===
      String(name || '')
        .trim()
        .toLowerCase()
  );
}
