import { Rpc } from "@opencode/plugin/rpc"

export const SmallImages = Rpc.define({
  id: "small-images",
  methods: {
    read: {
      input: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { data: { type: "string" } },
        required: ["data"],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
    stage: {
      input: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { rel: { type: "string" } },
        required: ["rel"],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {},
})
