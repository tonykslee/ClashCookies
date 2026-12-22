// Starts Swagger UI from the one OpenAPI specification (docs/api/openapi.json, served unchanged at
// /docs/openapi.json). Requests are sent only to the origin that served this page. Server credentials
// are not collected here; protected operations stay visible but cannot be tried from the docs page.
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
      var privatePaths = [
        "/api/v1/members/me",
        "/api/v1/clans/{tag}/members",
        "/api/v1/rosters",
        "/api/v1/rosters/{id}",
        "/api/v1/cwl/clans/{tag}/rotation",
        "/api/v1/cwl/clans/{tag}/round",
        "/api/v1/cwl/clans/{tag}/participants",
        "/api/v1/fwa/weight-health",
        "/api/v1/fwa/blacklist-clans",
        "/api/v1/fwa/wars",
        "/api/v1/fwa/wars/{warId}/roster",
      ];
      // Keep the private operations visible without collecting their server-side credentials.
      privatePaths.forEach(function (path) {
        if (spec.paths[path]) spec.paths[path].get.security = [];
      });
      delete spec.components.securitySchemes.memberServiceKey;
      delete spec.components.securitySchemes.blacklistRegistryKey;
      delete spec.components.securitySchemes.fwaArchiveReadKey;
      delete spec.components.securitySchemes.memberIdentity;
      delete spec.components.securitySchemes.rosterIdentity;
      delete spec.components.securitySchemes.weightHealthIdentity;
      window.ui = window.SwaggerUIBundle({
        spec: spec,
        dom_id: "#swagger-ui",
        presets: [window.SwaggerUIBundle.presets.apis],
        layout: "BaseLayout",
        deepLinking: false,
        persistAuthorization: false,
        // No third-party validator badge request.
        validatorUrl: null,
        plugins: [function () {
          return {
            statePlugins: {
              spec: {
                wrapSelectors: {
                  allowTryItOutFor: function (original) {
                    return function (path, method) {
                      return privatePaths.indexOf(path) < 0 && original(path, method);
                    };
                  },
                },
              },
            },
          };
        }],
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
