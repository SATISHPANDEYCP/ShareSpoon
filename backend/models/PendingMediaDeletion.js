import mongoose from 'mongoose';

// Keep the Cloudinary public ID until deletion succeeds.
export default mongoose.model('PendingMediaDeletion', new mongoose.Schema({ _id: String }));
