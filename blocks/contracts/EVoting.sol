// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "./Groth16Verifier.sol";

/// @title EVoting
/// @notice DVS election contract supporting Groth16 ZKP anonymous voting and permit-based direct voting.
/// @dev Candidate and vote totals are on-chain. For ZKP voting, voters register an anonymous Poseidon
///      identity commitment into an append-only Merkle tree and submit a Groth16 proof verified on-chain.
contract EVoting is Groth16Verifier {
    address public owner;

    struct Candidate {
        int256 id;
        string name;
        string symbol;
        uint256 voteCount;
        bool exists;
    }

    mapping(int256 => Candidate) public candidates;
    mapping(bytes32 => bool) public hasVoted;
    mapping(bytes32 => bool) public ballotRecorded;

    uint256 public totalVotes;
    uint256 public totalParticipants;
    uint256 public candidateCount;
    bool public candidatesLocked;
    bool public votingWindowLocked;
    bool public electionOpen;
    uint256 public votingStartTime;
    uint256 public votingEndTime;

    // Phase 3: Groth16 Zero-Knowledge Proof voting state
    uint256 public constant MERKLE_ROOT_HISTORY_SIZE = 32;
    uint256 public electionId;
    uint256 public currentMerkleRoot;
    uint256 public commitmentCount;
    uint256[32] public merkleRootHistory;
    uint256 public merkleRootHistoryIndex;
    mapping(uint256 => bool) public knownMerkleRoots;
    mapping(uint256 => bool) public zkpNullifierUsed;

    event CandidateAdded(int256 indexed candidateId, string name, string symbol);
    event CandidateRosterLocked(uint256 candidateCount);
    event VotingWindowConfigured(uint256 startsAt, uint256 endsAt);
    event ElectionOpened(uint256 startsAt, uint256 endsAt);
    event ElectionClosed(uint256 closedAt);
    event VoterParticipationRecorded(bytes32 indexed voterHash, uint256 totalParticipants);
    event AnonymousBallotTallied(bytes32 indexed ballotId, uint256 totalVotes);
    event ElectionIdSet(uint256 indexed electionId);
    event MerkleRootUpdated(uint256 indexed merkleRoot, uint256 commitmentCount);
    event ZkpBallotCast(uint256 indexed nullifierHash, uint256 totalVotes);

    modifier onlyOwner() {
        require(msg.sender == owner, "Only contract owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    function addCandidate(int256 _id, string memory _name, string memory _symbol) public onlyOwner {
        require(!candidatesLocked, "Candidate roster is locked");
        require(_id > 0, "Invalid candidate ID");
        require(!candidates[_id].exists, "Candidate ID already exists");
        require(bytes(_name).length > 0, "Candidate name required");
        require(bytes(_symbol).length > 0, "Candidate symbol required");
        candidates[_id] = Candidate(_id, _name, _symbol, 0, true);
        candidateCount += 1;
        emit CandidateAdded(_id, _name, _symbol);
    }

    function setVotingWindow(uint64 _start, uint64 _end) external onlyOwner {
        require(!votingWindowLocked, "Voting window is locked");
        require(!electionOpen, "Election already open");
        require(_start > 0 && _end > _start, "Invalid voting window");
        votingStartTime = _start;
        votingEndTime = _end;
        emit VotingWindowConfigured(_start, _end);
    }

    function lockVotingWindow() external onlyOwner {
        require(!votingWindowLocked, "Voting window already locked");
        require(votingStartTime > 0 && votingEndTime > votingStartTime, "Configure voting window first");
        votingWindowLocked = true;
    }

    function lockCandidates() external onlyOwner {
        require(!candidatesLocked, "Candidate roster already locked");
        require(candidateCount > 0, "Add candidates first");
        candidatesLocked = true;
        emit CandidateRosterLocked(candidateCount);
    }

    function openElection() external onlyOwner {
        require(!electionOpen, "Election already open");
        require(candidatesLocked && votingWindowLocked, "Election setup incomplete");
        require(block.timestamp >= votingStartTime, "Election has not reached start time");
        require(block.timestamp < votingEndTime, "Election window has ended");
        electionOpen = true;
        emit ElectionOpened(votingStartTime, votingEndTime);
    }

    function closeElection() external onlyOwner {
        require(electionOpen, "Election is not open");
        electionOpen = false;
        emit ElectionClosed(block.timestamp);
    }

    function recordParticipation(bytes32 _voterHash) external onlyOwner {
        require(electionOpen, "Election is not open");
        require(block.timestamp >= votingStartTime && block.timestamp < votingEndTime, "Outside voting window");
        require(candidatesLocked && votingWindowLocked, "Election setup incomplete");
        require(_voterHash != bytes32(0), "Invalid voter hash");
        require(!hasVoted[_voterHash], "This user has already cast a vote");

        hasVoted[_voterHash] = true;
        totalParticipants += 1;
        emit VoterParticipationRecorded(_voterHash, totalParticipants);
    }

    function recordAnonymousBallot(int256 _candidateId, bytes32 _ballotId) external onlyOwner {
        require(electionOpen, "Election is not open");
        require(block.timestamp >= votingStartTime && block.timestamp < votingEndTime, "Outside voting window");
        require(candidatesLocked && votingWindowLocked, "Election setup incomplete");
        require(candidates[_candidateId].exists, "Invalid candidate ID");
        require(_ballotId != bytes32(0), "Invalid ballot ID");
        require(!ballotRecorded[_ballotId], "Ballot ID already recorded");
        require(totalVotes < totalParticipants, "Ballot count cannot exceed recorded participants");

        ballotRecorded[_ballotId] = true;
        candidates[_candidateId].voteCount += 1;
        totalVotes += 1;
        emit AnonymousBallotTallied(_ballotId, totalVotes);
    }

    function getVotePermitDigest(
        address _voterWallet,
        bytes32 _voterHash,
        bytes32 _ballotId,
        uint256 _deadline
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encodePacked(
                    address(this),
                    block.chainid,
                    _voterWallet,
                    _voterHash,
                    _ballotId,
                    _deadline
                )
            );
    }

    function _recoverPermitSigner(
        bytes32 _digest,
        bytes calldata _signature
    ) internal pure returns (address) {
        require(_signature.length == 65, "Invalid permit signature length");
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(_signature.offset)
            s := calldataload(add(_signature.offset, 32))
            v := byte(0, calldataload(add(_signature.offset, 64)))
        }
        if (v < 27) {
            v += 27;
        }
        require(v == 27 || v == 28, "Invalid permit signature v");
        require(
            uint256(s) <= 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0,
            "Invalid permit signature s"
        );
        bytes32 ethSignedMessageHash = keccak256(
            abi.encodePacked("\x19Ethereum Signed Message:\n32", _digest)
        );
        return ecrecover(ethSignedMessageHash, v, r, s);
    }

    function castBallotWithPermit(
        int256 _candidateId,
        bytes32 _voterHash,
        bytes32 _ballotId,
        uint256 _deadline,
        bytes calldata _signature
    ) external {
        require(electionOpen, "Election is not open");
        require(block.timestamp >= votingStartTime && block.timestamp < votingEndTime, "Outside voting window");
        require(candidatesLocked && votingWindowLocked, "Election setup incomplete");
        require(block.timestamp <= _deadline, "Voting permit has expired");
        require(candidates[_candidateId].exists, "Invalid candidate ID");
        require(_voterHash != bytes32(0), "Invalid voter hash");
        require(!hasVoted[_voterHash], "This user has already cast a vote");
        require(_ballotId != bytes32(0), "Invalid ballot ID");
        require(!ballotRecorded[_ballotId], "Ballot ID already recorded");

        bytes32 digest = getVotePermitDigest(msg.sender, _voterHash, _ballotId, _deadline);
        address recovered = _recoverPermitSigner(digest, _signature);
        require(recovered != address(0) && recovered == owner, "Invalid voting permit");

        hasVoted[_voterHash] = true;
        totalParticipants += 1;
        ballotRecorded[_ballotId] = true;
        candidates[_candidateId].voteCount += 1;
        totalVotes += 1;

        emit VoterParticipationRecorded(_voterHash, totalParticipants);
        emit AnonymousBallotTallied(_ballotId, totalVotes);
    }

    function setElectionId(uint256 _electionId) external onlyOwner {
        require(_electionId > 0, "Invalid election ID");
        require(electionId == 0, "Election ID already set");
        electionId = _electionId;
        emit ElectionIdSet(_electionId);
    }

    function updateMerkleRoot(uint256 _newRoot, uint256 _commitmentCount) external onlyOwner {
        require(_newRoot != 0, "Invalid Merkle root");
        require(_commitmentCount >= commitmentCount, "Commitment count cannot decrease");
        currentMerkleRoot = _newRoot;
        commitmentCount = _commitmentCount;
        knownMerkleRoots[_newRoot] = true;
        merkleRootHistory[merkleRootHistoryIndex] = _newRoot;
        merkleRootHistoryIndex = (merkleRootHistoryIndex + 1) % MERKLE_ROOT_HISTORY_SIZE;
        emit MerkleRootUpdated(_newRoot, _commitmentCount);
    }

    function isKnownMerkleRoot(uint256 _root) public view returns (bool) {
        return _root != 0 && knownMerkleRoots[_root];
    }

    function castVoteWithZKP(
        uint256[2] calldata _pA,
        uint256[2][2] calldata _pB,
        uint256[2] calldata _pC,
        uint256 _merkleRoot,
        uint256 _nullifierHash,
        int256 _candidateId
    ) external {
        require(electionOpen, "Election is not open");
        require(block.timestamp >= votingStartTime && block.timestamp < votingEndTime, "Outside voting window");
        require(candidatesLocked && votingWindowLocked, "Election setup incomplete");
        require(electionId > 0, "Election ID not configured");
        require(_candidateId > 0 && candidates[_candidateId].exists, "Invalid candidate ID");
        require(_merkleRoot != 0 && knownMerkleRoots[_merkleRoot], "Unknown Merkle root");
        require(_nullifierHash != 0, "Invalid nullifier");
        require(!zkpNullifierUsed[_nullifierHash], "Nullifier already used");

        uint256[4] memory pubSignals = [
            _merkleRoot,
            _nullifierHash,
            electionId,
            uint256(_candidateId)
        ];
        require(
            this.verifyProof(_pA, _pB, _pC, pubSignals),
            "Invalid zero-knowledge proof"
        );

        zkpNullifierUsed[_nullifierHash] = true;
        totalParticipants += 1;
        candidates[_candidateId].voteCount += 1;
        totalVotes += 1;

        emit VoterParticipationRecorded(bytes32(_nullifierHash), totalParticipants);
        emit AnonymousBallotTallied(bytes32(_nullifierHash), totalVotes);
        emit ZkpBallotCast(_nullifierHash, totalVotes);
    }

    function getCount(int256 _candidateId) public view returns (uint256) {
        require(candidates[_candidateId].exists, "Invalid candidate ID");
        return candidates[_candidateId].voteCount;
    }
}
