import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appPath } from './appPages';
import { catchInstallOffer } from './install';
import { IPHONE_SAFARI, offerInstall, onDevice } from './installTesting';
import { InstallSuggestion } from './InstallSuggestion';

catchInstallOffer();

beforeEach(() => {
  localStorage.clear();
  // Forgets an earlier test's offer, as installing does.
  window.dispatchEvent(new Event('appinstalled'));
  // Where Chrome's offer comes when a pairing link opens.
  history.replaceState(null, '', appPath('/pair'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

const suggestion = () => screen.queryByRole('dialog', { name: 'Install S.H.I.T.' });

describe('the install suggestion', () => {
  it('on a phone’s tab Chrome offers to install, suggests it, and Install opens Chrome’s dialog', () => {
    onDevice();
    const { prompt, event } = offerInstall();
    // Chrome's own bar would make the same suggestion.
    expect(event.defaultPrevented).toBe(true);
    render(<InstallSuggestion />);
    expect(suggestion()).toHaveTextContent('For a better experience');
    expect(prompt).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(prompt).toHaveBeenCalledOnce();
    expect(suggestion()).toBeNull();
  });

  it('shows once Chrome offers to install, even after the page is up', () => {
    onDevice();
    render(<InstallSuggestion />);
    expect(suggestion()).toBeNull();
    act(() => void offerInstall());
    expect(suggestion()).toBeInTheDocument();
  });

  it('on iPhone Safari, Install says how: Share, then Add to Home Screen', () => {
    onDevice({ ua: IPHONE_SAFARI });
    render(<InstallSuggestion />);
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(suggestion()).toHaveTextContent('In Safari, tap Share, then Add to Home Screen.');
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(suggestion()).toBeNull();
  });

  for (const answer of ['Install', 'Not now', 'Close', undefined]) {
    it(`never shows again in this browser once shown${answer ? `, answered with ${answer}` : ''}`, () => {
      onDevice();
      offerInstall();
      const first = render(<InstallSuggestion />);
      expect(suggestion()).toBeInTheDocument();
      if (answer) fireEvent.click(screen.getByRole('button', { name: answer }));
      first.unmount();

      offerInstall();
      render(<InstallSuggestion />);
      expect(suggestion()).toBeNull();
      // Nor does it hold back Chrome's own bar any more.
      expect(offerInstall().event.defaultPrevented).toBe(false);
    });
  }

  const never: [string, Parameters<typeof onDevice>[0], boolean][] = [
    ['in the installed app', { installed: true }, true],
    ['on a desktop', { narrow: false, touch: false }, true],
    ['in a narrow desktop window', { touch: false }, true],
    ['on a tablet or a touch laptop', { narrow: false }, true],
    ['on a phone browser that offers no way', {}, false],
    ['in another iPhone browser', { ua: IPHONE_SAFARI.replace('Version/18.1', 'CriOS/131.0') }, false],
  ];
  for (const [where, device, offered] of never) {
    it(`never shows ${where}`, () => {
      onDevice(device);
      if (offered) offerInstall();
      render(<InstallSuggestion />);
      expect(suggestion()).toBeNull();
    });
  }

  const chromeBar: [string, Parameters<typeof onDevice>[0], string][] = [
    ['on a phone’s tab off the pair page', {}, appPath('/i/x/r/y')],
    ['on a tablet', { narrow: false }, appPath('/pair')],
    ['in the installed app', { installed: true }, appPath('/pair')],
  ];
  for (const [where, device, path] of chromeBar) {
    it(`leaves Chrome’s own bar alone ${where}, where the suggestion isn’t made`, () => {
      onDevice(device);
      history.replaceState(null, '', path);
      expect(offerInstall().event.defaultPrevented).toBe(false);
    });
  }

  it('never shows on an iPhone’s home screen app', () => {
    onDevice({ ua: IPHONE_SAFARI });
    Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
    try {
      render(<InstallSuggestion />);
      expect(suggestion()).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'standalone');
    }
  });
});
