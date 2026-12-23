/**
 * A system prompt people can change through the admin API without a deploy. `default` is used until they do.
 * `{{name}}` in either text is replaced by that variable, for the parts that code must keep up to date.
 * The admin API shows the values, so they must hold nothing secret.
 */
export interface EditablePrompt {
  default: string;
  variables?: Record<string, string>;
}

export const VARIABLE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;

export function renderPrompt(text: string, variables: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (placeholder, name: string) => (Object.hasOwn(variables, name) ? variables[name]! : placeholder));
}

export function unknownVariables(text: string, variables: Record<string, string>): string[] {
  const names = [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!);
  return [...new Set(names)].filter((name) => !Object.hasOwn(variables, name));
}
