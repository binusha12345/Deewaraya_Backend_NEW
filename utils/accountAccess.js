const isVerifiedOwner = (user) =>
  user?.role === "owner" &&
  (user.verified === true || user.verificationStatus === "verified") &&
  (!user.accountStatus || user.accountStatus === "active") &&
  (!user.status || user.status === "active");

const getAccountAccessError = (user) => {
  if (
    user?.accountStatus === "deactivated" ||
    user?.status === "banned" ||
    user?.status === "deactivated" ||
    user?.status === "rejected" ||
    user?.verificationStatus === "rejected"
  ) {
    return "This account is not active. Contact an administrator or your Boat Owner.";
  }
  if (user?.role === "owner_applicant" || user?.accountStatus === "approval_pending") {
    return "Your Boat Owner account is awaiting Admin approval.";
  }
  if (user?.accountStatus === "invited") {
    return "Activate your account using the invitation link before signing in.";
  }
  if (user?.role === "owner" && !isVerifiedOwner(user)) {
    return "Your Boat Owner account must be verified by an Admin before signing in.";
  }
  return null;
};

module.exports = { getAccountAccessError, isVerifiedOwner };
