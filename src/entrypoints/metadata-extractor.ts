import { extractPageMetadata } from '../core/lateron/metadata';

export default defineUnlistedScript({
  globalName: true,
  main() {
    return extractPageMetadata(document, location.href);
  },
});
