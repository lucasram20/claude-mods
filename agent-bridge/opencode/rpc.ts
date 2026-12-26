import { Rpc } from '@opencode/plugin/rpc'
import { PERMISSION_MODES } from '../core/types.ts'

const emptyObj = { type: 'object', properties: {}, additionalProperties: false } as const
const openObj = { type: 'object', additionalProperties: true } as const

/**
 * Shared OpenCode RPC contract between the server plugin (`opencode/index.ts`)
 * and the CLI TUI plugin (`opencode/tui.ts`). Uses pure JSON Schema for zero deps.
 */
export const AgentBridgeRpc = Rpc.define({
  id: 'agent-bridge',
  methods: {
    status: {
      input: emptyObj,
      output: openObj,
    },
    refresh: {
      input: emptyObj,
      output: openObj,
    },
    agyLoginStart: {
      input: emptyObj,
      output: openObj,
    },
    agyLoginSubmit: {
      input: {
        type: 'object',
        properties: { code: { type: 'string' } },
        required: ['code'],
        additionalProperties: false,
      },
      output: openObj,
    },
    agyLoginCancel: {
      input: emptyObj,
      output: openObj,
    },
    agyLogout: {
      input: emptyObj,
      output: openObj,
    },
    kiroLoginStart: {
      input: {
        type: 'object',
        properties: {
          social: { type: 'string', enum: ['google', 'github'] },
          license: { type: 'string', enum: ['free', 'pro'] },
        },
        additionalProperties: false,
      },
      output: openObj,
    },
    kiroLoginWait: {
      input: emptyObj,
      output: openObj,
    },
    kiroLoginCancel: {
      input: emptyObj,
      output: openObj,
    },
    kiroLogout: {
      input: emptyObj,
      output: openObj,
    },
    claudeLoginStart: {
      input: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['claudeai', 'console', 'sso'] },
        },
        additionalProperties: false,
      },
      output: openObj,
    },
    claudeLoginWait: {
      input: emptyObj,
      output: openObj,
    },
    claudeLoginCancel: {
      input: emptyObj,
      output: openObj,
    },
    claudeLogout: {
      input: emptyObj,
      output: openObj,
    },
    codexLoginStart: {
      input: {
        type: 'object',
        properties: {
          deviceAuth: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      output: openObj,
    },
    codexLoginWait: {
      input: emptyObj,
      output: openObj,
    },
    codexLoginCancel: {
      input: emptyObj,
      output: openObj,
    },
    codexLogout: {
      input: emptyObj,
      output: openObj,
    },
    setMode: {
      input: {
        type: 'object',
        properties: { permissionMode: { type: 'string', enum: [...PERMISSION_MODES] } },
        required: ['permissionMode'],
        additionalProperties: false,
      },
      output: openObj,
    },
    setKiroAgent: {
      input: {
        type: 'object',
        properties: { agent: { type: 'string' } },
        required: ['agent'],
        additionalProperties: false,
      },
      output: openObj,
    },
    closeSessions: {
      input: {
        type: 'object',
        properties: { provider: { type: 'string', enum: ['antigravity', 'kiro', 'claude', 'codex', 'all'] } },
        additionalProperties: false,
      },
      output: openObj,
    },
  },
  events: {},
})
