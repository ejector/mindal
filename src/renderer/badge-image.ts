// The Windows taskbar badge (an overlay icon): main asks the page to draw it (`onBadge`) because
// Electron draws no text into an image; the page answers with a PNG data URL (`app.badgeImage`).

/** The badge's size in pixels: twice the 16 px overlay icon, sharp at 200 % scaling. */
const SIZE = 32;

/** A red disc with the count's text (`9+` above 9) in white, as a PNG data URL. */
export function drawBadge(text: string): string {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const context = canvas.getContext('2d');
  if (!context) return canvas.toDataURL('image/png');
  context.fillStyle = '#d13438';
  context.beginPath();
  context.arc(SIZE / 2, SIZE / 2, SIZE / 2, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = '#ffffff';
  context.font = `bold ${text.length > 1 ? 16 : 22}px "Segoe UI", system-ui, sans-serif`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(text, SIZE / 2, SIZE / 2 + 1);
  return canvas.toDataURL('image/png');
}
