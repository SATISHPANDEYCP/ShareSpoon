import { useRef, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../utils/api';

export default function ConfirmPickup({ requestId, onConfirmed, disabled = false, className = 'btn-primary' }) {
  const dialog = useRef(null);
  const [otp, setOtp] = useState('');
  const [busy, setBusy] = useState(false);
  const endpoint = `/requests/${requestId}/confirm`;

  const start = async () => {
    setBusy(true);
    try {
      const { data } = await api.put(endpoint);
      if (!data.requiresOtp) throw new Error('Unable to start pickup verification');
      setOtp('');
      dialog.current?.showModal();
      toast.success(data.message || 'OTP sent to the requester');
    } catch (error) {
      toast.error(error.response?.data?.message || 'Unable to start pickup verification');
    } finally {
      setBusy(false);
    }
  };

  const verify = async event => {
    event.preventDefault();
    if (!/^\d{6}$/.test(otp)) return;
    setBusy(true);
    try {
      await api.put(endpoint, { otp });
      dialog.current.close();
      toast.success('Pickup confirmed');
      await onConfirmed();
    } catch (error) {
      toast.error(error.response?.data?.message || 'OTP verification failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className={className} disabled={disabled || busy} onClick={start}>Confirm Pickup</button>
      <dialog ref={dialog} aria-label="Confirm pickup with OTP" onCancel={event => { if (busy) event.preventDefault(); }}
        className="w-full max-w-md rounded-xl p-5 bg-white dark:bg-gray-800 text-gray-900 dark:text-white backdrop:bg-black/50">
        <form onSubmit={verify} className="space-y-4">
          <h3 className="text-lg font-semibold">Confirm pickup with OTP</h3>
          <label className="block">
            Enter the 6-digit code emailed to the requester.
            <input className="input mt-2 text-center tracking-widest" type="text" inputMode="numeric"
              autoComplete="one-time-code" autoFocus required maxLength={6} pattern="[0-9]{6}"
              value={otp} onChange={event => setOtp(event.target.value.replace(/\D/g, ''))} />
          </label>
          <div className="flex gap-2">
            <button type="button" className="btn-secondary flex-1" disabled={busy} onClick={() => dialog.current.close()}>Cancel</button>
            <button type="submit" className="btn-primary flex-1" disabled={busy || otp.length !== 6}>
              {busy ? 'Verifying...' : 'Verify OTP'}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
