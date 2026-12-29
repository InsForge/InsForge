import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@insforge/ui';
import {
  RazorpaySettingsPanel,
  useRazorpaySettings,
} from '#features/payments/components/RazorpaySettingsPanel';

const { mockGetConfig, mockUpsertConfig, mockRemoveConfig, mockSyncAll, mockRotateWebhookSecret } =
  vi.hoisted(() => ({
    mockGetConfig: vi.fn(),
    mockUpsertConfig: vi.fn(),
    mockRemoveConfig: vi.fn(),
    mockSyncAll: vi.fn(),
    mockRotateWebhookSecret: vi.fn(),
  }));

vi.mock('#features/payments/services/razorpay.service', () => ({
  razorpayService: {
    getConfig: mockGetConfig,
    upsertConfig: mockUpsertConfig,
    removeConfig: mockRemoveConfig,
    syncAll: mockSyncAll,
    getWebhookSetup: vi.fn(),
    rotateWebhookSecret: mockRotateWebhookSecret,
  },
}));

function TestRazorpayPanel() {
  const state = useRazorpaySettings(true);
  return (
    <RazorpaySettingsPanel
      activeTab="keys"
      state={state}
      isBusy={state.isPending}
      onGoToKeys={() => {}}
    />
  );
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <TestRazorpayPanel />
      </ToastProvider>
    </QueryClientProvider>
  );
}

describe('RazorpaySettingsPanel masked credential guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConfig.mockResolvedValue({
      keys: [
        { environment: 'test', keyType: 'api_key', value: 'rzp_test_****1234' },
        { environment: 'test', keyType: 'api_secret', value: '****5678' },
        { environment: 'test', keyType: 'webhook_secret', value: '****9012' },
        { environment: 'live', keyType: 'api_key', value: null },
        { environment: 'live', keyType: 'api_secret', value: null },
        { environment: 'live', keyType: 'webhook_secret', value: null },
      ],
    });
    mockUpsertConfig.mockResolvedValue({ keys: [] });
  });

  it('blocks saving when Key ID is replaced while Key Secret still holds its saved masked value', async () => {
    const user = userEvent.setup();
    renderPanel();

    const keyIdInput = (await screen.findByDisplayValue('rzp_test_****1234')) as HTMLInputElement;
    await user.clear(keyIdInput);
    await user.type(keyIdInput, 'rzp_test_replacement_id');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText('Please re-enter both Key ID and Key Secret to update.')
    ).toBeInTheDocument();
    expect(mockUpsertConfig).not.toHaveBeenCalled();
  });

  it('blocks saving when Key Secret is replaced while Key ID still holds its saved masked value', async () => {
    const user = userEvent.setup();
    renderPanel();

    await screen.findByDisplayValue('rzp_test_****1234');
    const keySecretInput = document.getElementById('razorpay-test-key-secret') as HTMLInputElement;
    await user.clear(keySecretInput);
    await user.type(keySecretInput, 'new_raw_secret_abcd');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText('Please re-enter both Key ID and Key Secret to update.')
    ).toBeInTheDocument();
    expect(mockUpsertConfig).not.toHaveBeenCalled();
  });

  it('submits updated credentials when both Key ID and Key Secret are replaced', async () => {
    const user = userEvent.setup();
    renderPanel();

    const keyIdInput = (await screen.findByDisplayValue('rzp_test_****1234')) as HTMLInputElement;
    const keySecretInput = document.getElementById('razorpay-test-key-secret') as HTMLInputElement;

    await user.clear(keyIdInput);
    await user.type(keyIdInput, 'rzp_test_newkey9999');
    await user.clear(keySecretInput);
    await user.type(keySecretInput, 'new_raw_secret_5678');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(mockUpsertConfig).toHaveBeenCalledWith({
      environment: 'test',
      keyId: 'rzp_test_newkey9999',
      keySecret: 'new_raw_secret_5678',
    });
  });
});
