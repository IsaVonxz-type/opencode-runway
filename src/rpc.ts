import { Rpc } from "@opencode/plugin/rpc"

export const UsageRpc = Rpc.define({
  id: "opencode-runway",
  methods: {
    snapshot: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          claude: {},
          chatgpt: {},
          anthropicOAuth: { type: "boolean" },
          openaiOAuth: { type: "boolean" },
        },
        required: ["claude", "chatgpt", "anthropicOAuth", "openaiOAuth"],
        additionalProperties: false,
      },
    },
  },
  events: {
    observed: { schema: { type: "object", additionalProperties: false } },
  },
})
