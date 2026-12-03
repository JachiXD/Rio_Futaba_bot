// index.html loads this file, which simply brings in the app module.
//
// Her app used to be shipped as a gzip + base64 payload split across two files,
// because the repository's old write path truncated anything over about 17 KB.
// That path is gone, so the real module is served as itself: readable in the
// repository, cache-busted by the version on the import below.
//
// vrm-lite.js is imported first, and on purpose: it has to have replaced
// window.fetch before anything asks the network for her body.
import './vrm-lite.js?v=9';
import './app.src.js?v=62';
