import { Command } from "commander";

export const cacheCommand = new Command("cache")
  .description("Manage the LLM response cache");

cacheCommand
  .command("stats")
  .description("View LLM cache statistics")
  .action(async () => {
    try {
      const { Indexer, LLMCacheManager } = await import("@vortex/engine");
      const stats = await LLMCacheManager.getStats(new Indexer().workspaceRoot);
      console.log("\nLLM Cache Statistics\n");
      console.log(`Entries:    ${stats.entries.toLocaleString()}`);
      console.log(`Saved API Calls: ${stats.hits.toLocaleString()}`);
      const storageMB = (stats.storage / 1024 / 1024).toFixed(2);
      console.log(`Storage Used:    ${storageMB} MB\n`);
    } catch (err) {
      console.error("Failed to retrieve cache stats:", err);
    }
  });

cacheCommand
  .command("clear")
  .description("Clear all entries from the LLM cache")
  .action(async () => {
    try {
      const { Indexer, LLMCacheManager } = await import("@vortex/engine");
      await LLMCacheManager.clearCache(new Indexer().workspaceRoot);
      console.log("✅ LLM Cache cleared successfully.");
    } catch (err) {
      console.error("Failed to clear LLM cache:", err);
    }
  });
