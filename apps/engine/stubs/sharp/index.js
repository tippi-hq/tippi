// Stands in for `sharp`, which transformers.js imports for image models. Dotkin embeds only
// text, and sharp's prebuilt libvips binary is LGPL-3.0, outside the licences we ship.
export default function sharp() {
  throw new Error('Image processing is not included in Dotkin');
}
