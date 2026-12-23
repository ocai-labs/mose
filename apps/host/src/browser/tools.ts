// The runner's tool descriptors as host tools: a zod schema built from each descriptor's JSON Schema (so the SDK
// checks the model's arguments before they cross to the box), executed through the AgentBrowser.
import { jsonSchema } from 'ai';
import { z } from 'zod';
import type { HostTool } from '../tools/host-tool.ts';
import type { AgentBrowser } from './agent-browser.ts';
import type { ToolDescriptor } from './runner-client.ts';

const schemas = new Map<string, unknown>();

function schemaOf(descriptor: ToolDescriptor) {
  const key = JSON.stringify(descriptor.inputSchema);
  let schema = schemas.get(key);
  if (!schema) {
    try {
      schema = z.fromJSONSchema(descriptor.inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
    } catch {
      // A schema zod cannot rebuild still goes to the model as JSON Schema; the runner checks it strictly anyway.
      schema = jsonSchema(descriptor.inputSchema as Parameters<typeof jsonSchema>[0]);
    }
    schemas.set(key, schema);
  }
  return schema as HostTool['inputSchema'];
}

export function browserTools(browser: AgentBrowser, descriptors: readonly ToolDescriptor[]): HostTool[] {
  return descriptors.map(descriptor => ({
    name: descriptor.name,
    description: descriptor.description,
    inputSchema: schemaOf(descriptor),
    execute: (input, { scope }) => browser.call(scope, descriptor.name, input),
  }));
}
