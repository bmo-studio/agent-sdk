import type { Agent, Tool, ToolContext } from "../runtime/define.js";
import { ToolFailure, type FakeTool } from "./suite.js";

export interface FakedAgent {
  agent: Agent;
  /** The fakes that cannot be used. Known once the agent's toolkits have loaded. */
  problems(): string[];
}

/**
 * The agent with none of its tools' own code: each call goes to the suite's fake, and `onBroken` hears of a call that has
 * none or whose fake broke, which the agent is not to blame for. Names, descriptions, input checks and approvals stay the agent's.
 */
export function withFakeTools(agent: Agent, fakes: Record<string, FakeTool>, onBroken: (error: Error) => void): FakedAgent {
  const known = new Set<string>();
  const fakeOf = (name: string) => (Object.hasOwn(fakes, name) ? fakes[name] : undefined);

  function faked(tool: Tool): Tool {
    known.add(tool.name);
    const fake = fakeOf(tool.name);
    const run = typeof fake === "object" ? fake.run : (_ctx: ToolContext, input: unknown) => fake?.(input);
    return {
      ...(typeof fake === "object" ? fake : tool),
      async run(ctx, input) {
        let broken: Error;
        try {
          const answer = await run(ctx, input);
          if (answer !== undefined) return answer;
          broken = new Error(`the evals have no fake answer for this call of ${tool.name}`);
        } catch (error) {
          if (error instanceof ToolFailure) throw new Error(error.message, { cause: error });
          broken = new Error(`the fake of ${tool.name} broke: ${error instanceof Error ? error.message : String(error)}`);
        }
        onBroken(broken);
        throw broken;
      },
    };
  }

  const tools = agent.tools.map((entry) => (entry.kind === "tool" ? faked(entry) : { ...entry, load: async (deps: Parameters<typeof entry.load>[0]) => (await entry.load(deps)).map(faked) }));
  // After the agent's own, so that one a toolkit loads under the same name is not there twice.
  const added = Object.values(fakes).filter((fake) => typeof fake === "object").map(faked);
  return {
    agent: { ...agent, tools: [...tools, ...added] },
    problems: () => Object.keys(fakes).filter((name) => !known.has(name)).map((name) => `the evals fake the tool ${name}, which the agent does not have`),
  };
}
