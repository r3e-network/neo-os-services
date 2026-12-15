//! The send port's production implementation: custody signature, Neo N3
//! broadcast, and application-log confirmation.
//!
//! Two rules come from `docs/RELAYER_DURABLE_V2.md` and decide the outcome
//! classification below.
//!
//! * *A mempool acceptance is never a successful delivery by itself.* Only a
//!   concrete application log with a concrete `vmstate` produces a receipt.
//! * *A timeout or arbitrary RPC error is never treated as transaction
//!   absence.* Anything that does not establish what happened is
//!   [`SubmitOutcome::Unknown`], which the state machine turns into
//!   `SUBMISSION_UNKNOWN` rather than a retryable failure.
//!
//! Signing is a separate step from broadcasting on purpose: the caller journals
//! the signed bytes between the two, which is the whole point of
//! journal-before-broadcast. Nothing here writes to any store.

use neo_os_chain_n3::custody::CustodyClient;
use neo_os_chain_n3::rpc::NeoRpcClient;
use neo_os_chain_n3::tx::{
    transaction_execution, transaction_execution_with_timeout, CustodySigner, CustodySignerAdapter,
};
use neo_os_chain_n3::HttpTransport;
use neo_os_core::base64::encode_standard;
use neo_os_core::n3_tx::parse_unsigned_tx;

use crate::sponsor::{SignedTx, SponsorSubmit, SubmitOutcome, VmReceipt};

/// Signs one sponsor transaction and puts it on the Neo N3 network.
pub struct ChainSubmit<C: HttpTransport, R: HttpTransport> {
    pub custody: CustodyClient<C>,
    pub signer: CustodySigner,
    pub rpc: NeoRpcClient<R>,
    /// How many application-log observations to make before giving up. Giving
    /// up is `Unknown`, never "absent".
    pub confirm_attempts: u32,
    /// Wait between observations, in milliseconds.
    pub confirm_wait_ms: u64,
    /// How to wait between observations. Injected so the polling is testable
    /// without real time, matching `neo_os_chain_n3::tx::Waiter`.
    pub wait: Box<dyn Fn(u64) + Send + Sync>,
}

impl<C: HttpTransport, R: HttpTransport> ChainSubmit<C, R> {
    /// One observation attempt, then `Unknown`. Nothing here decides that a
    /// missing log means the transaction is absent.
    fn observe(&self, tx_hash: &str) -> SubmitOutcome {
        let attempts = self.confirm_attempts.max(1);
        for attempt in 0..attempts {
            if let Ok(outcome) = transaction_execution(&self.rpc, tx_hash) {
                return SubmitOutcome::Confirmed(VmReceipt {
                    tx_hash: tx_hash.into(),
                    vm_state: outcome.vm_state,
                    exception: outcome.exception,
                });
            }
            if attempt + 1 < attempts {
                (self.wait)(self.confirm_wait_ms);
            }
        }
        SubmitOutcome::Unknown
    }
}

impl<C: HttpTransport, R: HttpTransport> SponsorSubmit for ChainSubmit<C, R> {
    fn sign(&self, envelope_hex: &str) -> Result<SignedTx, String> {
        let bytes = hex::decode(envelope_hex).map_err(|_| "the envelope is not hexadecimal")?;
        let envelope = parse_unsigned_tx(&bytes)
            .map_err(|error| format!("the envelope is unusable: {error}"))?;

        // The sponsor signs a transaction whose fee payer is the sponsor key.
        // Anything else would spend the key's witness on a transaction that
        // settles against another account.
        let declared = format!("0x{}", hex::encode(envelope.signer));
        let configured = self.signer.script_hash.trim().to_ascii_lowercase();
        let configured = configured.strip_prefix("0x").unwrap_or(&configured);
        let declared = declared.trim_start_matches("0x").to_ascii_lowercase();
        if configured != declared {
            return Err(format!(
                "the envelope names fee payer 0x{declared}, not the sponsor key {}",
                self.signer.script_hash
            ));
        }

        let adapter = CustodySignerAdapter {
            client: &self.custody,
            signer: &self.signer,
        };
        let witness = adapter.sign(envelope_hex)?;
        adapter.verify_witness(&witness)?;

        let raw = envelope.serialize_signed(std::slice::from_ref(&witness));
        Ok(SignedTx {
            tx_hash: envelope.hash_display(),
            raw_base64: encode_standard(&raw),
        })
    }

    fn observe_signed(&self, signed: &SignedTx) -> Option<VmReceipt> {
        // One read round for late receipts. Share a second across the
        // configured nodes without entering the full confirmation wait.
        let outcome = transaction_execution_with_timeout(&self.rpc, &signed.tx_hash, 1_000).ok()?;
        Some(VmReceipt {
            tx_hash: signed.tx_hash.clone(),
            vm_state: outcome.vm_state,
            exception: outcome.exception,
        })
    }

    fn broadcast_and_confirm(&self, signed: &SignedTx) -> SubmitOutcome {
        match self.rpc.send_raw_transaction(&signed.raw_base64) {
            // The node accepted the bytes. Acceptance is not confirmation.
            Ok(true) => self.observe(&signed.tx_hash),
            // The node read the bytes and refused them. Nothing is in flight,
            // so the journalled signature can simply be resent.
            Ok(false) => SubmitOutcome::Rejected(
                "sendrawtransaction refused the signed transaction".to_string(),
            ),
            // The response may have been lost after admission. Only a
            // matching application log can settle this attempt.
            Err(_) => self
                .observe_signed(signed)
                .map(SubmitOutcome::Confirmed)
                .unwrap_or(SubmitOutcome::Unknown),
        }
    }
}
