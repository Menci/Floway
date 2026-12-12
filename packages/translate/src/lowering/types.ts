export interface LoweringStreamRestorer<Event> {
  readonly push: (event: Event) => Event[];
  readonly flush: () => Event[];
}

export type LowerRequestResult<Payload, Restorers extends object = Record<never, never>> =
  | { readonly kind: 'unchanged' }
  | ({ readonly kind: 'rewritten'; readonly payload: Payload } & Restorers)
  | {
    readonly kind: 'error';
    readonly message: string;
    readonly param: string;
  };
