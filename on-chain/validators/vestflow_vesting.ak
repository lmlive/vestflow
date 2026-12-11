//// VestFlow vesting validator.
////
//// This is a thin dispatch wrapper — all validation logic is the
//// ContractsLibrary linear-vesting predicates
//// (input-output-hk/contracts-library-aiken, Apache-2.0), composed here
//// exactly as the library's reference validator does. It compiles to the
//// same script hash the @contracts-library/meshjs builders pin
//// (22de5b9b…), so on-chain and off-chain cannot drift apart; the build
//// verifies that (see docs/EVIDENCE.md).
////
//// Datum:    VestingDatum { beneficiary, locker, vesting[], start, end, recovery }
//// Redeemer: Claim  — beneficiary withdraws the vested portion; the
////                    unvested remainder stays locked under the same datum.
////           Cancel — locker recovers the remainder after recovery_time.

use cardano/transaction.{OutputReference, Transaction, find_input}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{
  Cancel, Claim, VestingDatum, VestingRedeemer,
}

validator vestflow_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        linear.validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> linear.validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}
