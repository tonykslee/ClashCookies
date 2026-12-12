// Starts Swagger UI from the one OpenAPI specification (docs/api/openapi.json, served unchanged at
// /docs/openapi.json). Requests are sent only to the origin that served this page. Nothing is stored:
// the bearer token lives in page memory and is gone when the tab closes (no persistAuthorization).
(function () {
  "use strict";
  var root = document.getElementById("swagger-ui");

  function fail(message) {
    root.textContent = message;
  }

  fetch("/docs/openapi.json", { credentials: "omit", cache: "no-store" })
    .then(function (response) {
      if (!response.ok) throw new Error("status " + response.status);
      return response.json();
    })
    .then(function (spec) {
      // The specification lists every place the API can run; this page can only reach its own origin.
      spec.servers = [{ url: window.location.origin, description: "This server" }];
      window.ui = window.SwaggerUIBundle({
        spec: spec,
        dom_id: "#swagger-ui",
        presets: [window.SwaggerUIBundle.presets.apis],
        layout: "BaseLayout",
        deepLinking: false,
        persistAuthorization: false,
        // No third-party validator badge request.
        validatorUrl: null,
        supportedSubmitMethods: ["get"],
        requestInterceptor: function (request) {
          request.credentials = "omit";
          return request;
        },
      });
    })
    .catch(function () {
      fail("The API documentation could not be loaded. Try again shortly.");
    });
})();
