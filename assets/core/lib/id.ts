/** Text IDs are generated in application code for database portability. */
export function newId(): string {
  return crypto.randomUUID();
}
