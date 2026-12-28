pragma circom 2.1.6;

include "../../node_modules/circomlib/circuits/poseidon.circom";
include "../../node_modules/circomlib/circuits/mux1.circom";

template VoteCircuit(DEPTH) {
    // Private inputs (held only on the voter's device)
    signal input identityNullifier;
    signal input identityTrapdoor;
    signal input pathElements[DEPTH];
    signal input pathIndices[DEPTH];

    // Public inputs (verified on-chain in Groth16Verifier & EVoting)
    signal input merkleRoot;
    signal input nullifierHash;
    signal input electionId;
    signal input candidateId;

    // 1. Compute identityCommitment = Poseidon(identityNullifier, identityTrapdoor)
    component commitmentHasher = Poseidon(2);
    commitmentHasher.inputs[0] <== identityNullifier;
    commitmentHasher.inputs[1] <== identityTrapdoor;

    // 2. Verify Merkle tree inclusion against merkleRoot
    signal currentHash[DEPTH + 1];
    currentHash[0] <== commitmentHasher.out;

    component hashers[DEPTH];
    component muxLeft[DEPTH];
    component muxRight[DEPTH];

    for (var i = 0; i < DEPTH; i++) {
        // Enforce pathIndices[i] is binary (0 = current is left, 1 = current is right)
        pathIndices[i] * (pathIndices[i] - 1) === 0;

        muxLeft[i] = Mux1();
        muxLeft[i].c[0] <== currentHash[i];
        muxLeft[i].c[1] <== pathElements[i];
        muxLeft[i].s <== pathIndices[i];

        muxRight[i] = Mux1();
        muxRight[i].c[0] <== pathElements[i];
        muxRight[i].c[1] <== currentHash[i];
        muxRight[i].s <== pathIndices[i];

        hashers[i] = Poseidon(2);
        hashers[i].inputs[0] <== muxLeft[i].out;
        hashers[i].inputs[1] <== muxRight[i].out;
        currentHash[i + 1] <== hashers[i].out;
    }

    currentHash[DEPTH] === merkleRoot;

    // 3. Compute & enforce election-scoped nullifierHash = Poseidon(identityNullifier, electionId)
    component nullifierHasher = Poseidon(2);
    nullifierHasher.inputs[0] <== identityNullifier;
    nullifierHasher.inputs[1] <== electionId;
    nullifierHasher.out === nullifierHash;

    // 4. Cryptographically bind candidateId into the R1CS proof so it cannot be tampered with
    signal candidateIdSquared;
    candidateIdSquared <== candidateId * candidateId;
}

component main {public [merkleRoot, nullifierHash, electionId, candidateId]} = VoteCircuit(10);
