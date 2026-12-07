import { connectorFromFile, defineAgent, defineConfig, skillFromFile } from "@lobu/cli/config";

export default defineConfig({
  agents: [
    defineAgent({
      id: "xbox",
      name: "Xbox",
      skills: [skillFromFile("./connector/xbox-live-copilot.skill.md", { name: "xbox-live-copilot" })],
    }),
  ],
  connectors: [connectorFromFile("./connector/xbox-mcp.connector.ts")],
});
