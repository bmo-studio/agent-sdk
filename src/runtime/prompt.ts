/** A system prompt people can change through the admin API without a deploy. `default` is used until they do. */
export interface EditablePrompt {
  default: string;
}
