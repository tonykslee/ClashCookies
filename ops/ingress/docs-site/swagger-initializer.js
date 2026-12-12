// Interactive documentation for the Dusk REST API. Served by the ingress at /docs.
// The contract is /docs/openapi.json, the repository's docs/api/openapi.json byte for byte.
// Credentials: entered by the visitor, held in this page's memory only (persistAuthorization is
// off, so nothing is written to browser storage) and sent only to this origin.
window.onload = function () {
  window.ui = SwaggerUIBundle({
    url: "/docs/openapi.json",
    dom_id: "#swagger-ui",
    presets: [SwaggerUIBundle.presets.apis],
    layout: "BaseLayout",
    persistAuthorization: false,
    deepLinking: false,
    validatorUrl: null, // never send the specification to the public validator service
    docExpansion: "list",
    supportedSubmitMethods: ["get"],
    requestInterceptor: function (request) {
      // The specification names the public server; send the call to the origin that served this
      // page instead (identical in production, and the only host a scratch run can reach). Refuse
      // anything that is not this origin's API or documentation, so a key can go nowhere else.
      var target = new URL(request.url, window.location.origin);
      var local = target.pathname.indexOf("/api/v1/") === 0;
      if (local) {
        request.url = window.location.origin + target.pathname + target.search;
        return request;
      }
      if (target.origin === window.location.origin && target.pathname.indexOf("/docs/") === 0) return request;
      throw new Error("blocked: requests may only go to this server's API");
    },
  });
};
