// CloudFront Function (runtime cloudfront-js-2.0), viewer-request event, on the web distribution.
// The web app is a Next.js static export with trailingSlash: false, so each page is a file:
// /login -> /login.html, /customers/view -> /customers/view.html, / -> /index.html.
// Also redirects the two old dynamic-route URLs so links that were already shared keep working:
//   /customers/<uuid>  -> 301 /customers/view?id=<uuid>
//   /capture/<uuid>    -> 301 /capture?key=<uuid>   (printed QR codes and embedded iframes)
// Tested by apps/web/test/viewer-request.test.mjs. Keep it free of anything cloudfront-js-2.0 lacks.

var UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
var LEGACY = [
  { pattern: new RegExp("^/customers/(" + UUID + ")/?$"), to: "/customers/view?id=" },
  { pattern: new RegExp("^/capture/(" + UUID + ")/?$"), to: "/capture?key=" },
];

function handler(event) {
  var request = event.request;
  var uri = request.uri;

  for (var i = 0; i < LEGACY.length; i++) {
    var match = LEGACY[i].pattern.exec(uri);
    if (match) {
      return {
        statusCode: 301,
        statusDescription: "Moved Permanently",
        headers: { location: { value: LEGACY[i].to + match[1].toLowerCase() }, "cache-control": { value: "max-age=3600" } },
      };
    }
  }

  if (uri === "/" || uri === "") {
    request.uri = "/index.html";
    return request;
  }
  // "/login/" -> "/login"
  if (uri.length > 1 && uri.charAt(uri.length - 1) === "/") uri = uri.substring(0, uri.length - 1);
  var last = uri.substring(uri.lastIndexOf("/") + 1);
  // Files (/_next/static/…/x.js, /favicon.ico, RSC .txt payloads) are served as they are.
  if (last.indexOf(".") === -1) uri = uri + ".html";
  request.uri = uri;
  return request;
}
