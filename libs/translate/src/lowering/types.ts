export interface LoweringStreamRestorer<Event> {
  readonly push: (event: Event) => Event[];
  readonly flush: () => Event[];
}

export type LowerRequestResult<Payload, StreamEvent = never> =
  | { readonly kind: 'unchanged' }
  | ([StreamEvent] extends [never]
    ? { readonly kind: 'rewritten'; readonly payload: Payload }
    : {
        readonly kind: 'rewritten';
        readonly payload: Payload;
        readonly createStreamRestorer: () => LoweringStreamRestorer<StreamEvent>;
      })
  | {
    readonly kind: 'error';
    readonly message: string;
    readonly param: string;
  };
