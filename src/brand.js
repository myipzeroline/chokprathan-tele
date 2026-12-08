/** The platform's brand: its name and its two PNGs in src/brand (the mark alone, and the mark with the wordmark). */
import { loadPngs, pngLink, servePngs } from './png-files.js';

export const BRAND = Object.freeze({ name: 'ZEROGATEPAYKH', icon: 'zerogatepaykh-icon.png', logo: 'zerogatepaykh-logo.png' });

const PNGS = loadPngs(new URL('./brand/', import.meta.url), [BRAND.icon, BRAND.logo]);

/** '/brand/zerogatepaykh-icon.png?v=…': the mark (256x256), the console's icon. */
export const brandIconPath = () => pngLink('/brand', PNGS, BRAND.icon);
/** '/brand/zerogatepaykh-logo.png?v=…': mark + wordmark (640x158), the sign-in page and the payment page. */
export const brandLogoPath = () => pngLink('/brand', PNGS, BRAND.logo);

export const registerBrand = (app) => servePngs(app, '/brand', PNGS);
