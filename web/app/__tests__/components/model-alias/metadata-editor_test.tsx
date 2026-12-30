import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { MetadataEditor } from '../../../src/components/model-alias/metadata-editor';
import { i18n } from '../../../src/i18n';
import type { AnnouncedMetadata } from '@floway-dev/gateway-contracts';
import { renderInApp } from '@floway-dev/web-winui/testing';

const imageInputLabel = i18n.t('models.editor.imageInput');
const imageDetailOriginalLabel = i18n.t('models.editor.imageDetailOriginal');

const initialValue: AnnouncedMetadata = {
  generation: {
    reasoning: {
      effort: { supported: ['low'], default: 'low' },
    },
  },
};

function Harness() {
  const [value, setValue] = useState(initialValue);
  return <>
    <MetadataEditor disabled={false} issues={{}} kind="generation" onChange={setValue} readOnly={false} value={value} />
    <output>{JSON.stringify(value.generation?.reasoning?.effort?.supported)}</output>
  </>;
}

function DetailHarness({ initial }: { initial: AnnouncedMetadata }) {
  const [value, setValue] = useState(initial);
  return <>
    <MetadataEditor disabled={false} issues={{}} kind="generation" onChange={setValue} readOnly={false} value={value} />
    <output data-testid="detail">{String(value.generation?.image_detail_original)}</output>
  </>;
}

describe('model alias metadata editor', () => {
  it('preserves a comma while another supported effort is being entered', () => {
    renderInApp(<Harness />);
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: i18n.t('models.aliases.metadata.efforts') });

    fireEvent.change(input, { target: { value: 'low,' } });
    expect(input.value).toBe('low,');

    fireEvent.change(input, { target: { value: 'low, custom' } });
    expect(input.value).toBe('low, custom');
    expect(screen.getByRole('status').textContent).toBe('["low","custom"]');

    fireEvent.blur(input);
    expect(input.value).toBe('low, custom');
  });

  it('groups input modality switches under one non-repeating heading', () => {
    renderInApp(<DetailHarness initial={{}} />);
    expect(screen.getByRole('group', { name: i18n.t('models.editor.inputModalities') })).toBeTruthy();
    expect(screen.getAllByText(imageInputLabel)).toHaveLength(1);
  });

  it('keeps audio input enabled when changing image support', () => {
    renderInApp(<DetailHarness initial={{}} />);
    const audio = screen.getByRole<HTMLInputElement>('switch', { name: i18n.t('models.editor.audioInput') });
    const image = screen.getByRole<HTMLInputElement>('switch', { name: imageInputLabel });
    fireEvent.click(audio);
    fireEvent.click(image);
    expect(audio.checked && image.checked).toBe(true);
    fireEvent.click(image);
    expect(audio.checked).toBe(true);
  });

  it('can select audio alone and cannot deselect the last input', () => {
    renderInApp(<DetailHarness initial={{}} />);
    const text = screen.getByRole<HTMLInputElement>('switch', { name: i18n.t('models.editor.textInput') });
    const audio = screen.getByRole<HTMLInputElement>('switch', { name: i18n.t('models.editor.audioInput') });
    expect(text.disabled).toBe(true);
    fireEvent.click(audio);
    fireEvent.click(text);
    expect(text.checked).toBe(false);
    expect(audio.checked && audio.disabled).toBe(true);
  });

  it('can select image output alone and cannot deselect the last output modality', () => {
    renderInApp(<DetailHarness initial={{}} />);
    const textOutput = screen.getByRole<HTMLInputElement>('switch', { name: i18n.t('models.editor.textOutput') });
    const imageOutput = screen.getByRole<HTMLInputElement>('switch', { name: i18n.t('models.editor.imageOutput') });
    expect(textOutput.checked && textOutput.disabled).toBe(true);
    fireEvent.click(imageOutput);
    expect(textOutput.disabled).toBe(false);
    fireEvent.click(textOutput);
    expect(textOutput.checked).toBe(false);
    expect(imageOutput.checked && imageOutput.disabled).toBe(true);
  });

  it('round-trips a false detail claim rather than collapsing it to absent', () => {
    // `false` is the upstream stating it rejects detail 'original', not the
    // absence of a statement, so switching the claim off stores `false` rather
    // than deleting the field the way `reasoning.adaptive` does.
    renderInApp(<DetailHarness initial={{ generation: { modalities: { input: ['text', 'image'], output: ['text'] }, image_detail_original: true } }} />);
    fireEvent.click(screen.getByRole('switch', { name: imageDetailOriginalLabel }));

    expect(screen.getByTestId('detail').textContent).toBe('false');
  });

  it('gates can_disable behind at least one reasoning control and clears it when all controls are turned off', () => {
    function ReasoningHarness() {
      const [value, setValue] = useState<AnnouncedMetadata>({});
      return <>
        <MetadataEditor disabled={false} issues={{}} kind="generation" onChange={setValue} readOnly={false} value={value} />
        <output data-testid="reasoning">{JSON.stringify(value.generation?.reasoning ?? null)}</output>
      </>;
    }
    renderInApp(<ReasoningHarness />);
    const adaptive = screen.getByRole<HTMLInputElement>('switch', { name: i18n.t('models.aliases.metadata.adaptive') });
    const canDisable = screen.getByRole<HTMLInputElement>('switch', { name: i18n.t('models.aliases.metadata.canDisable') });
    expect(canDisable.disabled).toBe(true);
    fireEvent.click(adaptive);
    expect(canDisable.disabled).toBe(false);
    fireEvent.click(canDisable);
    expect(screen.getByTestId('reasoning').textContent).toBe('{"adaptive":true,"can_disable":true}');
    fireEvent.click(adaptive);
    expect(canDisable.disabled).toBe(true);
    expect(screen.getByTestId('reasoning').textContent).toBe('null');
  });
});
