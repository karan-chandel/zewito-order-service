const ContactUs = require('../models/ContactUs');
const { uploadBufferToCloudinary } = require('../middlewares/upload');
const path = require('path');
const fs = require('fs');

// @desc    Submit a contact us form (Public route - no auth required)
// @route   POST /api/v1/contact-us
exports.submitContactUs = async (req, res, next) => {
  try {
    const { name, email, phone, subject, message, category } = req.body;

    // Validation
    if (!name || !email || !phone || !subject || !message) {
      return res.status(400).json({
        success: false,
        error: 'Name, email, phone, subject, and message are required'
      });
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid email format'
      });
    }

    // Phone validation
    if (phone.length < 10) {
      return res.status(400).json({
        success: false,
        error: 'Invalid phone number'
      });
    }

    // Create contact us record
    const contactUs = await ContactUs.create({
      name: name.trim(),
      email: email.trim(),
      phone: phone.trim(),
      subject: subject.trim(),
      message: message.trim(),
      category: category || 'general',
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
  
    res.status(201).json({
      success: true,
      message: 'Thank you for contacting us. We will get back to you soon.',
      data: {
        contactUsId: contactUs._id,
        status: contactUs.status
      }
    });

  } catch (err) {
    next(err);
  }
};

// @desc    Submit contact us form with file attachment
// @route   POST /api/v1/contact-us/with-attachment
exports.submitContactUsWithAttachment = async (req, res, next) => {
  try {
    const { name, email, phone, subject, message, category } = req.body;

    // Validation
    if (!name || !email || !phone || !subject || !message) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      return res.status(400).json({
        success: false,
        error: 'Name, email, phone, subject, and message are required'
      });
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      return res.status(400).json({
        success: false,
        error: 'Invalid email format'
      });
    }

    // Phone validation
    if (String(phone).trim().length < 10) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      return res.status(400).json({
        success: false,
        error: 'Invalid phone number'
      });
    }

    // Create contact us record
    const contactUsData = {
      name: name.trim(),
      email: email.trim(),
      phone: phone.trim(),
      subject: subject.trim(),
      message: message.trim(),
      category: category || 'general',
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    };

    if (req.file) {
      if (req.file.buffer) {
        try {
          const uploadRes = await uploadBufferToCloudinary(req.file.buffer, "Zewito/contact-us");
          contactUsData.attachment = uploadRes.secure_url;
        } catch (err) {
          console.error("ContactUs attachment upload error:", err);
          return res.status(502).json({
            success: false,
            error: "Failed to upload attachment. Please try again."
          });
        }
      } else if (req.file.filename) {
        contactUsData.attachment = `/uploads/menu-items/${req.file.filename}`;
      }
    }

    const contactUs = await ContactUs.create(contactUsData);

    res.status(201).json({
      success: true,
      message: 'Thank you for contacting us. We will get back to you soon.',
      data: {
        contactUsId: contactUs._id,
        status: contactUs.status,
        attachment: contactUs.attachment || null
      }
    });

  } catch (err) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    next(err);
  }
};

// @desc    Get specific contact us message (Admin/Super-Admin only)
// @route   GET /api/v1/contact-us/:id
exports.getContactUsById = async (req, res, next) => {
  try {
    const contactUs = await ContactUs.findById(req.params.id);
    
    if (!contactUs) {
      return res.status(404).json({
        success: false,
        error: 'Contact us message not found'
      });
    }

    // Mark as read
    if (contactUs.status === 'new') {
      contactUs.status = 'read';
      await contactUs.save();
    }

    res.json({
      success: true,
      data: contactUs
    });

  } catch (err) {
    next(err);
  }
};

// @desc    Get all contact us messages (Admin/Super-Admin only)
// @route   GET /api/v1/contact-us
exports.getAllContactUs = async (req, res, next) => {
  try {
    const { status, category, page = 1, limit = 20, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const filter = {};
    
    if (status) {
      filter.status = status;
    }
    
    if (category) {
      filter.category = category;
    }

    const ALLOWED_SORT_FIELDS = new Set(['createdAt', 'updatedAt', 'status', 'category', 'name']);
    const safeSortBy = ALLOWED_SORT_FIELDS.has(sortBy) ? sortBy : 'createdAt';
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

    const sortOptions = {};
    sortOptions[safeSortBy] = sortOrder === 'asc' ? 1 : -1;

    const skip = (pageNum - 1) * limitNum;

    const messages = await ContactUs.find(filter)
      .sort(sortOptions)
      .skip(skip)
      .limit(limitNum);

    const total = await ContactUs.countDocuments(filter);
    const totalPages = Math.ceil(total / limitNum) || 1;

    res.json({
      success: true,
      data: messages,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalMessages: total,
        hasNext: pageNum < totalPages,
        hasPrev: pageNum > 1,
        limit: limitNum
      }
    });

  } catch (err) {
    next(err);
  }
};

// @desc    Reply to a contact us message
// @route   PUT /api/v1/contact-us/:id/reply
exports.replyToContactUs = async (req, res, next) => {
  try {
    const { reply } = req.body;

    if (!reply) {
      return res.status(400).json({
        success: false,
        error: 'Reply message is required'
      });
    }

    const contactUs = await ContactUs.findByIdAndUpdate(
      req.params.id,
      {
        'adminReply.reply': reply.trim(),
        'adminReply.repliedAt': new Date(),
        'adminReply.repliedBy': req.user._id || req.admin._id,
        status: 'replied'
      },
      { new: true }
    );

    if (!contactUs) {
      return res.status(404).json({
        success: false,
        error: 'Contact us message not found'
      });
    }

    res.json({
      success: true,
      message: 'Reply sent successfully',
      data: contactUs
    });

  } catch (err) {
    next(err);
  }
};

// @desc    Update contact us message status
// @route   PUT /api/v1/contact-us/:id/status
exports.updateStatus = async (req, res, next) => {
  try {
    const { status } = req.body;

    if (!['new', 'read', 'replied', 'closed'].includes(status)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid status. Must be new, read, replied, or closed'
      });
    }

    const contactUs = await ContactUs.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true }
    );

    if (!contactUs) {
      return res.status(404).json({
        success: false,
        error: 'Contact us message not found'
      });
    }

    res.json({
      success: true,
      message: 'Status updated successfully',
      data: contactUs
    });

  } catch (err) {
    next(err);
  }
};

// @desc    Delete a contact us message (Admin/Super-Admin only)
// @route   DELETE /api/v1/contact-us/:id
exports.deleteContactUs = async (req, res, next) => {
  try {
    const contactUs = await ContactUs.findByIdAndDelete(req.params.id);

    if (!contactUs) {
      return res.status(404).json({
        success: false,
        error: 'Contact us message not found'
      });
    }

    // Delete local attachment if stored under /uploads/ (skip remote Cloudinary URLs)
    if (contactUs.attachment && contactUs.attachment.startsWith('/uploads/')) {
      const uploadsRoot = path.resolve(__dirname, '..', '..', 'uploads');
      const filePath = path.resolve(__dirname, '..', '..', contactUs.attachment.replace(/^\/+/, ''));
      if (filePath.startsWith(uploadsRoot) && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }

    res.json({
      success: true,
      message: 'Contact us message deleted successfully'
    });

  } catch (err) {
    next(err);
  }
};
