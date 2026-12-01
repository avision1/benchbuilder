import { api } from "./api.js";
import { buildRequest, initializeBuilder } from "./builder.js";
import { initializeResults, runBenchmark } from "./results.js";
import { $, handle, tab } from "./ui.js";

handle(async () => {
  const schema = await api("/v1");
  $("metric-list").textContent = schema.score_metrics.join(" · ");
  document.querySelectorAll("[data-close-editor]").forEach((control) => {
    control.onclick = () => $("editor").close();
  });
  $("builder-tab").onclick = () => tab("builder");
  $("results-tab").onclick = () => tab("results");
  $("run").onclick = handle(() => runBenchmark(buildRequest()));
  initializeBuilder();
  initializeResults();
  tab("builder");
})();
