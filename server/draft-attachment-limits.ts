export const draftAttachmentLimitMiB = 16;
export const draftAttachmentLimitBytes = draftAttachmentLimitMiB * 1024 * 1024;
export const draftAttachmentBase64Limit = 4 * Math.ceil(draftAttachmentLimitBytes / 3);
