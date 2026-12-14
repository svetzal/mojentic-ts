/** Where the OpenAI gateway sends requests, and how it authenticates them. */
export class OpenAIConnection {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string
  ) {}

  url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  authorization(): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}` };
  }

  /** Headers for a request with a JSON body. */
  headers(): Record<string, string> {
    return { 'Content-Type': 'application/json', ...this.authorization() };
  }
}
