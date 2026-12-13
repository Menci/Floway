import { concatTextValues, type TextValue } from '@floway-dev/protocols/common';

export interface TextContribution<Channel extends string> {
  readonly channel: Channel;
  readonly field: string;
  readonly text: string;
}

export interface TextValueContribution<Channel extends string> {
  readonly channel: Channel;
  readonly text: TextValue;
}

export interface TextGroup<Part extends object> {
  text: string;
  readonly fields: Array<{ readonly part: Part; readonly field: string; readonly offset: number }>;
}

export interface TextPlacement {
  /** Concatenated text channel in which offset locates this field. */
  readonly enclosingText: string;
  readonly offset: number;
}

export type TextPlacementIndex = Map<object, Map<string, TextPlacement>>;

export const collectTextGroups = <Part extends object, Channel extends string>(
  parts: readonly Part[],
  project: (part: Part) => TextContribution<Channel> | undefined,
): Map<Channel, TextGroup<Part>> => {
  const channels = new Map<Channel, TextGroup<Part>>();
  for (const part of parts) {
    const projected = project(part);
    if (projected === undefined) continue;
    const channel = channels.get(projected.channel) ?? { text: '', fields: [] };
    channel.fields.push({ part, field: projected.field, offset: channel.text.length });
    channel.text += projected.text;
    channels.set(projected.channel, channel);
  }
  return channels;
};

export const collectTextValueGroups = <Part extends object, Channel extends string>(
  parts: readonly Part[],
  project: (part: Part) => TextValueContribution<Channel> | undefined,
): Map<Channel, TextValue> => {
  const partsByChannel = new Map<Channel, TextValue[]>();
  for (const part of parts) {
    const projected = project(part);
    if (projected === undefined) continue;
    let group = partsByChannel.get(projected.channel);
    if (group === undefined) {
      group = [];
      partsByChannel.set(projected.channel, group);
    }
    group.push(projected.text);
  }
  const channels = new Map<Channel, TextValue>();
  for (const [channel, texts] of partsByChannel) {
    channels.set(channel, concatTextValues(...texts));
  }
  return channels;
};

export const collectTextPlacementIndex = <Part extends object>(
  channels: ReadonlyMap<string, TextGroup<Part>>,
  views: TextPlacementIndex,
): void => {
  for (const channel of channels.values()) {
    for (const { part, field, offset } of channel.fields) {
      const fields = views.get(part) ?? new Map();
      fields.set(field, { enclosingText: channel.text, offset });
      views.set(part, fields);
    }
  }
};
