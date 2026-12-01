// RFC 9110 §6.4.1 / Fetch null-body status codes: 1xx, 204, 205, and 304
// responses must not carry a message body.
export const allowsBody = (status: number): boolean =>
  status >= 200 && status !== 204 && status !== 205 && status !== 304;
