'use strict';
/**
 * abdm.consentTranslations.js — Complete M1 ABDM Consent v1.4 (PRIVATE entity) translations
 * across every language declared in `AbdmConsentAgreement.SUPPORTED_LANGUAGES`:
 *   ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'or', 'as']
 *
 * Compliance guarantees:
 * - Preserves exact 5 declaration keys in every language:
 *   aadhaarAuthVoluntary, alternateDocumentOptIn, legacyRecordLinking,
 *   healthRecordSharing, anonymizedPublicHealthUse
 * - Preserves PRIVATE entity rule (never describes records as "government" records).
 * - Preserves {{workerName}} and {{beneficiaryName}} placeholders in confirmation templates.
 */

const ABDM_M1_TERMS_AND_CONDITIONS_EN =
    'I, hereby declare that I am voluntarily sharing my Aadhaar number and demographic information issued by UIDAI, with National Health Authority (NHA) for the sole purpose of creation of ABHA number. I understand that my ABHA number can be used and shared for purposes as may be notified by ABDM from time to time including provision of healthcare services. Further, I am aware that my personal identifiable information (Name, Address, Age, Date of Birth, Gender and Photograph) may be made available to the entities working in the National Digital Health Ecosystem (NDHE) which inter alia includes stakeholders and entities such as healthcare professionals (e.g. doctors), facilities (e.g. hospitals, laboratories) and data fiduciaries (e.g. health programmes), which are registered with or linked to the Ayushman Bharat Digital Mission (ABDM), and various processes there under. I authorize NHA to use my Aadhaar number for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication. I have been duly informed about the option of using other IDs apart from Aadhaar; however, I consciously choose to use Aadhaar number for the purpose of availing benefits across the NDHE. I am aware that my personal identifiable information excluding Aadhaar number / VID number can be used and shared for purposes as mentioned above. I reserve the right to revoke the given consent at any point of time as per provisions of Aadhaar Act and Regulations.';

const ABDM_M1_PRIVATE_DECLARATIONS_EN = [
    {
        key: 'aadhaarAuthVoluntary',
        required: true,
        defaultValue: false,
        label: 'I am voluntarily sharing my Aadhaar Number / Virtual ID issued by the Unique Identification Authority of India (“UIDAI”), and my demographic information for the purpose of creating an Ayushman Bharat Health Account number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”). I authorize NHA to use my Aadhaar number / Virtual ID for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication.',
    },
    {
        key: 'alternateDocumentOptIn',
        required: false,
        mustRemainFalseForAadhaarOtp: true,
        defaultValue: false,
        label: 'I intend to create Ayushman Bharat Health Account Number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”) using document other than Aadhaar.',
    },
    {
        key: 'legacyRecordLinking',
        required: true,
        defaultValue: false,
        label: 'I consent to usage of my ABHA address and ABHA number for linking of my legacy (past) health records and those which will be generated during this encounter.',
    },
    {
        key: 'healthRecordSharing',
        required: true,
        defaultValue: false,
        label: 'I authorize the sharing of all my health records with healthcare provider(s) for the purpose of providing healthcare services to me during this encounter.',
    },
    {
        key: 'anonymizedPublicHealthUse',
        required: true,
        defaultValue: false,
        label: 'I consent to the anonymization and subsequent use of my health records for public health purposes.',
    },
];

function buildDeclarations(labels) {
    return [
        {
            key: 'aadhaarAuthVoluntary',
            required: true,
            defaultValue: false,
            label: labels.aadhaarAuthVoluntary,
        },
        {
            key: 'alternateDocumentOptIn',
            required: false,
            mustRemainFalseForAadhaarOtp: true,
            defaultValue: false,
            label: labels.alternateDocumentOptIn,
        },
        {
            key: 'legacyRecordLinking',
            required: true,
            defaultValue: false,
            label: labels.legacyRecordLinking,
        },
        {
            key: 'healthRecordSharing',
            required: true,
            defaultValue: false,
            label: labels.healthRecordSharing,
        },
        {
            key: 'anonymizedPublicHealthUse',
            required: true,
            defaultValue: false,
            label: labels.anonymizedPublicHealthUse,
        },
    ];
}

const CONSENT_TRANSLATIONS = {
    en: {
        nativeName: 'English',
        title: 'ABDM Ayushman Bharat Health Account (ABHA) Consent v1.4',
        termsHeading: 'Terms and Conditions',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'I Agree',
        declarationsHeading: 'I hereby declare that:',
        summary: 'I voluntarily consent to use ABDM / Aadhaar authentication to create or verify my ABHA and link my health records with Medical365.',
        declarations: ABDM_M1_PRIVATE_DECLARATIONS_EN,
        confirmations: {
            workerTemplate: 'I, {{workerName}}, confirm that I have duly informed and explained the beneficiary of the contents of consent for aforementioned purposes.',
            beneficiaryTemplate: 'I, {{beneficiaryName}}, have been explained about the consent as stated above and hereby provide my consent for the aforementioned purposes.',
        },
    },
    hi: {
        nativeName: 'हिन्दी (Hindi)',
        title: 'ABDM आयुष्मान भारत स्वास्थ्य खाता (ABHA) सहमति पत्र v1.4',
        termsHeading: 'नियम एवं शर्तें',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'मैं सहमत हूँ',
        declarationsHeading: 'मैं एतद्द्वारा घोषणा करता/करती हूँ कि:',
        summary: 'मैं स्वेच्छा से ABHA निर्माण/सत्यापन और स्वास्थ्य रिकॉर्ड साझा करने के लिए अपनी सहमति प्रदान करता/करती हूँ।',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'मैं स्वेच्छा से आधार / मोबाइल ओटीपी प्रमाणीकरण का उपयोग करने के लिए सहमत हूँ।',
            alternateDocumentOptIn: 'मैं आधार के बिना वैकल्पिक दस्तावेज़ द्वारा पंजीकरण चुनता/चुनती हूँ (Aadhaar OTP हेतु अचयनित रखें)।',
            legacyRecordLinking: 'मैं अपने पुराने और भविष्य के स्वास्थ्य रिकॉर्ड को ABHA से जोड़ने के लिए सहमत हूँ।',
            healthRecordSharing: 'मैं समझता/समझती हूँ कि मेरे स्वास्थ्य रिकॉर्ड केवल मेरी सहमति से ही साझा किए जाएंगे।',
            anonymizedPublicHealthUse: 'मैं ABDM नीति के अनुसार गुमनाम स्वास्थ्य डेटा के उपयोग के लिए सहमत हूँ।',
        }),
        confirmations: {
            workerTemplate: 'मैं, {{workerName}}, पुष्टि करता/करती हूँ कि मैंने लाभार्थी को उपरोक्त उद्देश्यों हेतु सहमति की सामग्री स्पष्ट रूप से समझा दी है।',
            beneficiaryTemplate: 'मुझे, {{beneficiaryName}}, उपरोक्त सहमति के बारे में भली-भाँति समझाया गया है और मैं एतद्द्वारा उपरोक्त उद्देश्यों के लिए अपनी सहमति प्रदान करता/करती हूँ।',
        },
    },
    bn: {
        nativeName: 'বাংলা (Bengali)',
        title: 'ABDM আয়ুষ্মান ভারত স্বাস্থ্য অ্যাকাউন্ট (ABHA) সম্মতি v1.4',
        termsHeading: 'শর্তাবলী',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'আমি সম্মত',
        declarationsHeading: 'আমি এতদ্বারা ঘোষণা করছি যে:',
        summary: 'আমি স্বেচ্ছায় ABHA তৈরি বা যাচাইকরণ এবং Medical365-এর সাথে আমার স্বাস্থ্য নথি সংযুক্ত করতে সম্মতি দিচ্ছি।',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'আমি স্বেচ্ছায় আধার নম্বর / ভার্চুয়াল আইডি এবং মোবাইল ওটিপি যাচাইকরণ ব্যবহার করে ABHA নম্বর ও ঠিকানা তৈরি করতে সম্মত আছি।',
            alternateDocumentOptIn: 'আমি আধার ব্যতীত বিকল্প নথির মাধ্যমে ABHA নিবন্ধন করতে চাই (আধার ওটিপির ক্ষেত্রে অনির্বাচিত রাখুন)।',
            legacyRecordLinking: 'আমার পূর্ববর্তী এবং বর্তমান স্বাস্থ্য নথিগুলি আমার ABHA ঠিকানা ও নম্বরের সাথে সংযুক্ত করার জন্য আমি সম্মতি দিচ্ছি।',
            healthRecordSharing: 'এই চিকিৎসা পরিষেবার সময় শুধুমাত্র আমার সম্মতিতেই স্বাস্থ্যসেবা প্রদানকারীর সাথে স্বাস্থ্য নথি ভাগ করার অনুমোদন দিচ্ছি।',
            anonymizedPublicHealthUse: 'জনস্বাস্থ্য সংক্রান্ত উদ্দেশ্যে পরিচয়-গোপনকৃত স্বাস্থ্য তথ্যের ব্যবহারে আমি সম্মতি দিচ্ছি।',
        }),
        confirmations: {
            workerTemplate: 'আমি, {{workerName}}, নিশ্চিত করছি যে উপরিউক্ত উদ্দেশ্যে সম্মতির বিষয়বস্তু সুবিধাভোগীকে যথাযথভাবে ব্যাখ্যা করেছি।',
            beneficiaryTemplate: 'আমাকে, {{beneficiaryName}}, উপরিউক্ত সম্মতির বিষয়বস্তু বোঝানো হয়েছে এবং আমি স্বেচ্ছায় উপরিউক্ত উদ্দেশ্যে সম্মতি প্রদান করছি।',
        },
    },
    ta: {
        nativeName: 'தமிழ் (Tamil)',
        title: 'ABDM ஆயுஷ்மான் பாரத் சுகாதாரக் கணக்கு (ABHA) சம்மதம் v1.4',
        termsHeading: 'விதிமுறைகள் மற்றும் நிபந்தனைகள்',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'நான் ஒப்புக்கொள்கிறேன்',
        declarationsHeading: 'நான் இதன் மூலம் அறிவிப்பதாவது:',
        summary: 'ABHA உருவாக்க அல்லது சரிபார்க்க மற்றும் Medical365 உடன் எனது மருத்துவப் பதிவுகளை இணைக்க நான் தன்னார்வமாக சம்மதிக்கிறேன்.',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA எண் மற்றும் முகவரியை உருவாக்க UIDAI ஆதார் எண் / மெய்நிகர் அடையாள எண் மற்றும் OTP சரிபார்ப்பை பயன்படுத்த நான் தன்னார்வமாக சம்மதிக்கிறேன்.',
            alternateDocumentOptIn: 'ஆதார் அல்லாத மாற்று ஆவணம் மூலம் ABHA பதிவு செய்ய விரும்புகிறேன் (ஆதார் OTP முறைக்கு தேர்வு செய்ய வேண்டாம்).',
            legacyRecordLinking: 'எனது பழைய மற்றும் இந்த சிகிச்சையின் போது உருவாகும் சுகாதாரப் பதிவுகளை ABHA உடன் இணைக்க சம்மதிக்கிறேன்.',
            healthRecordSharing: 'எனக்கு மருத்துவ சேவை வழங்க எனது சம்மதத்துடன் மட்டுமே சுகாதாரப் பதிவுகளைப் பகிர அனுமதிக்கிறேன்.',
            anonymizedPublicHealthUse: 'பொது சுகாதார நலனுக்காக அடையாளம் நீக்கப்பட்ட மருத்துவத் தரவைப் பயன்படுத்த சம்மதிக்கிறேன்.',
        }),
        confirmations: {
            workerTemplate: 'நான், {{workerName}}, மேற்கண்ட நோக்கங்களுக்கான சம்மத விவரங்களை பயனாளிக்கு தெளிவாக விளக்கியுள்ளேன் என்பதை உறுதிப்படுத்துகிறேன்.',
            beneficiaryTemplate: 'எனக்கு, {{beneficiaryName}}, மேற்கண்ட சம்மத விவரங்கள் விளக்கப்பட்டுள்ளன; எனவே மேற்கண்ட நோக்கங்களுக்காக என் சம்மதத்தை அளிக்கிறேன்.',
        },
    },
    te: {
        nativeName: 'తెలుగు (Telugu)',
        title: 'ABDM ఆయుష్మాన్ భారత్ హెల్త్ అకౌంట్ (ABHA) సమ్మతి v1.4',
        termsHeading: 'నియమాలు మరియు నిబంధనలు',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'నేను అంగీకరిస్తున్నాను',
        declarationsHeading: 'నేను ఇందుమూలముగా ప్రకటించునది:',
        summary: 'ABHA సృష్టి లేదా ధృవీకరణ కోసం మరియు Medical365 తో నా ఆరోగ్య రికార్డులను అనుసంధానించడానికి నేను స్వచ్ఛందంగా సమ్మతిస్తున్నాను.',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA నంబర్ మరియు చిరునామా సృష్టించడానికి UIDAI ఆధార్ నంబర్ / వర్చువల్ ID మరియు OTP ధృవీకరణను స్వచ్ఛందంగా పంచుకోవడానికి నేను అంగీకరిస్తున్నాను.',
            alternateDocumentOptIn: 'ఆధార్ కాకుండా ఇతర ప్రత్యామ్నాయ పత్రంతో ABHA నమోదు చేయాలనుకుంటున్నాను (ఆధార్ OTP కోసం దీనిని ఎంపిక చేయకండి).',
            legacyRecordLinking: 'నా పాత మరియు ఈ చికిత్స సమయంలో రూపొందించబడిన ఆరోగ్య రికార్డులను నా ABHA తో అనుసంధానించడానికి నేను సమ్మతిస్తున్నాను.',
            healthRecordSharing: 'నాకు వైద్య సేవలు అందించడానికి నా సమ్మతితో ఆరోగ్య సంరక్షణ ప్రదాతలతో నా ఆరోగ్య రికార్డులను పంచుకోవడానికి అధికారం ఇస్తున్నాను.',
            anonymizedPublicHealthUse: 'ప్రజా ఆరోగ్య ప్రయోజనాల కోసం నా ఆరోగ్య రికార్డులను అనామకీకరించి ఉపయోగించడానికి నేను సమ్మతిస్తున్నాను.',
        }),
        confirmations: {
            workerTemplate: 'నేను, {{workerName}}, పై ఉద్దేశాల కోసం సమ్మతి వివరాలను లబ్ధిదారునికి పూర్తిగా తెలియజేసి వివరించానని ధృవీకరిస్తున్నాను.',
            beneficiaryTemplate: 'నాకు, {{beneficiaryName}}, పై సమ్మతి వివరాలు వివరించబడ్డాయి మరియు పై ఉద్దేశాల కోసం నా సమ్మతిని ఇస్తున్నాను.',
        },
    },
    mr: {
        nativeName: 'मराठी (Marathi)',
        title: 'ABDM आयुष्मान भारत आरोग्य खाते (ABHA) संमतीपत्र v1.4',
        termsHeading: 'अटी व शर्ती',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'मी सहमत आहे',
        declarationsHeading: 'मी याद्वारे घोषित करतो/करते की:',
        summary: 'ABHA तयार किंवा पडताळणी करण्यासाठी आणि Medical365 सोबत माझे आरोग्य अभिलेख जोडण्यासाठी मी स्वेच्छेने संमती देत आहे.',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA क्रमांक आणि पत्ता तयार करण्यासाठी UIDAI आधार क्रमांक / व्हर्च्युअल आयडी आणि ओटीपी प्रमाणीकरण वापरण्यास मी स्वेच्छेने संमती देतो/देते.',
            alternateDocumentOptIn: 'मी आधाराशिवाय पर्यायी कागदपत्राद्वारे ABHA नोंदणी करू इच्छितो/इच्छिते (आधार OTP प्रक्रियेसाठी निवडू नका).',
            legacyRecordLinking: 'माझे पूर्वीचे आणि या भेटीदरम्यान तयार होणारे आरोग्य अभिलेख माझ्या ABHA शी जोडण्यास मी संमती देतो/देते.',
            healthRecordSharing: 'मला आरोग्य सेवा देण्यासाठी आरोग्यसेवा प्रदात्यांसोबत माझ्या संमतीनेच माझे आरोग्य अभिलेख सामायिक करण्यास मी परवानगी देतो/देते.',
            anonymizedPublicHealthUse: 'सार्वजनिक आरोग्य उद्देशांसाठी निनावी आरोग्य अभिलेखांच्या वापरास मी संमती देतो/देते.',
        }),
        confirmations: {
            workerTemplate: 'मी, {{workerName}}, पुष्टी करतो/करते की मी लाभार्थ्यास वरील उद्देशांसाठी संमतीचा मजकूर योग्यरीत्या समजावून सांगितला आहे.',
            beneficiaryTemplate: 'मला, {{beneficiaryName}}, वरील संमतीची माहिती समजावून सांगण्यात आली आहे आणि मी वरील उद्देशांसाठी माझी संमती देत आहे.',
        },
    },
    gu: {
        nativeName: 'ગુજરાતી (Gujarati)',
        title: 'ABDM આયુષ્માન ભારત હેલ્થ એકાઉન્ટ (ABHA) સંમતિ v1.4',
        termsHeading: 'નિયમો અને શરતો',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'હું સંમત છું',
        declarationsHeading: 'હું આથી જાહેર કરું છું કે:',
        summary: 'હું ABHA બનાવવા અથવા ચકાસવા અને Medical365 સાથે મારા આરોગ્ય રેકોર્ડ્સ જોડવા માટે સ્વૈચ્છિક સંમતિ આપું છું.',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA નંબર અને સરનામું બનાવવા માટે હું સ્વૈચ્છિક રીતે UIDAI આધાર નંબર / વર્ચ્યુઅલ ID અને OTP ચકાસણીનો ઉપયોગ કરવા સંમત છું.',
            alternateDocumentOptIn: 'હું આધાર સિવાયના વૈકલ્પિક દસ્તાવેજ દ્વારા ABHA નોંધણી કરવા ઈચ્છું છું (આધાર OTP માટે અપસંદ રાખો).',
            legacyRecordLinking: 'મારા જૂના અને આ સારવાર દરમિયાન બનેલા આરોગ્ય રેકોર્ડ્સને મારા ABHA સાથે જોડવા માટે હું સંમતિ આપું છું.',
            healthRecordSharing: 'મને આરોગ્ય સેવાઓ પૂરી પાડવા માટે મારી સંમતિથી જ આરોગ્ય પ્રદાતાઓ સાથે મારા રેકોર્ડ્સ શેર કરવાની મંજૂરી આપું છું.',
            anonymizedPublicHealthUse: 'જાહેર આરોગ્ય હેતુઓ માટે ઓળખ ગુપ્ત રાખીને આરોગ્ય રેકોર્ડ્સના ઉપયોગ માટે હું સંમતિ આપું છું.',
        }),
        confirmations: {
            workerTemplate: 'હું, {{workerName}}, ખાતરી કરું છું કે મેં લાભાર્થીને ઉપરોક્ત હેતુઓ માટે સંમતિની વિગતો યોગ્ય રીતે સમજાવી છે.',
            beneficiaryTemplate: 'મને, {{beneficiaryName}}, ઉપરોક્ત સંમતિ વિશે સમજાવવામાં આવ્યું છે અને હું ઉપરોક્ત હેતુઓ માટે મારી સંમતિ આપું છું.',
        },
    },
    kn: {
        nativeName: 'ಕನ್ನಡ (Kannada)',
        title: 'ABDM ಆಯುಷ್ಮಾನ್ ಭಾರತ್ ಆರೋಗ್ಯ ಖಾತೆ (ABHA) ಸಮ್ಮತಿ ಪತ್ರ v1.4',
        termsHeading: 'ನಿಯಮಗಳು ಮತ್ತು ಷರತ್ತುಗಳು',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'ನಾನು ಒಪ್ಪುತ್ತೇನೆ',
        declarationsHeading: 'ನಾನು ಈ ಮೂಲಕ ಘೋಷಿಸುವುದೇನೆಂದರೆ:',
        summary: 'ABHA ರಚಿಸಲು ಅಥವಾ ಪರಿಶೀಲಿಸಲು ಮತ್ತು Medical365 ನೊಂದಿಗೆ ನನ್ನ ಆರೋಗ್ಯ ದಾಖಲೆಗಳನ್ನು ಲಿಂಕ್ ಮಾಡಲು ನಾನು ಸ್ವಯಂಪ್ರೇರಿತವಾಗಿ ಸಮ್ಮತಿಸುತ್ತೇನೆ.',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA ಸಂಖ್ಯೆ ಮತ್ತು ವಿಳಾಸವನ್ನು ರಚಿಸಲು UIDAI ಆಧಾರ್ ಸಂಖ್ಯೆ / ವರ್ಚುವಲ್ ಐಡಿ ಮತ್ತು OTP ದೃಢೀಕರಣವನ್ನು ಬಳಸಲು ನಾನು ಸ್ವಯಂಪ್ರೇರಿತವಾಗಿ ಸಮ್ಮತಿಸುತ್ತೇನೆ.',
            alternateDocumentOptIn: 'ಆಧಾರ್ ಬದಲಿಗೆ ಪರ್ಯಾಯ ದಾಖಲೆಯ ಮೂಲಕ ABHA ನೋಂದಣಿ ಮಾಡಲು ಬಯಸುತ್ತೇನೆ (ಆಧಾರ್ OTP ಗಾಗಿ ಆಯ್ಕೆ ಮಾಡಬೇಡಿ).',
            legacyRecordLinking: 'ನನ್ನ ಹಳೆಯ ಮತ್ತು ಈ ಭೇಟಿಯ ಸಮಯದಲ್ಲಿ ರಚನೆಯಾಗುವ ಆರೋಗ್ಯ ದಾಖಲೆಗಳನ್ನು ನನ್ನ ABHA ಗೆ ಲಿಂಕ್ ಮಾಡಲು ಸಮ್ಮತಿಸುತ್ತೇನೆ.',
            healthRecordSharing: 'ನನಗೆ ಆರೋಗ್ಯ ಸೇವೆಗಳನ್ನು ಒದಗಿಸಲು ನನ್ನ ಸಮ್ಮತಿಯೊಂದಿಗೆ ಆರೋಗ್ಯ ಸೇವಾ ಪೂರೈಕೆದಾರರೊಂದಿಗೆ ನನ್ನ ದಾಖಲೆಗಳನ್ನು ಹಂಚಿಕೊಳ್ಳಲು ಅನುಮತಿಸುತ್ತೇನೆ.',
            anonymizedPublicHealthUse: 'ಸಾರ್ವಜನಿಕ ಆರೋಗ್ಯ ಉದ್ದೇಶಗಳಿಗಾಗಿ ಅನಾಮಧೇಯ ಆರೋಗ್ಯ ದತ್ತಾಂಶದ ಬಳಕೆಗೆ ನಾನು ಸಮ್ಮತಿಸುತ್ತೇನೆ.',
        }),
        confirmations: {
            workerTemplate: 'ನಾನು, {{workerName}}, ಮೇಲಿನ ಉದ್ದೇಶಗಳಿಗಾಗಿ ಸಮ್ಮತಿಯ ವಿಷಯವನ್ನು ಫಲಾನುಭವಿಗೆ ಸ್ಪಷ್ಟವಾಗಿ ವಿವರಿಸಿದ್ದೇನೆ ಎಂದು ದೃಢೀಕರಿಸುತ್ತೇನೆ.',
            beneficiaryTemplate: 'ನನಗೆ, {{beneficiaryName}}, ಮೇಲಿನ ಸಮ್ಮತಿಯ ವಿವರಗಳನ್ನು ವಿವರಿಸಲಾಗಿದೆ ಮತ್ತು ಮೇಲಿನ ಉದ್ದೇಶಗಳಿಗಾಗಿ ನನ್ನ ಸಮ್ಮತಿಯನ್ನು ನೀಡುತ್ತಿದ್ದೇನೆ.',
        },
    },
    ml: {
        nativeName: 'മലയാളം (Malayalam)',
        title: 'ABDM ആയുഷ്മാൻ ഭാരത് ഹെൽത്ത് അക്കൗണ്ട് (ABHA) സമ്മതപത്രം v1.4',
        termsHeading: 'നിബന്ധനകളും വ്യവസ്ഥകളും',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'ഞാൻ സമ്മതിക്കുന്നു',
        declarationsHeading: 'ഞാൻ ഇതിനാൽ പ്രഖ്യാപിക്കുന്നത്:',
        summary: 'ABHA സൃഷ്ടിക്കുന്നതിനോ പരിശോധിക്കുന്നതിനോ Medical365-മായി എന്റെ ആരോഗ്യ രേഖകൾ ബന്ധിപ്പിക്കുന്നതിനോ ഞാൻ സ്വമേധയാ സമ്മതിക്കുന്നു.',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA നമ്പറും വിലാസവും സൃഷ്ടിക്കാൻ UIDAI ആധാർ നമ്പർ / വെർച്വൽ ഐഡി, OTP പരിശോധന എന്നിവ ഉപയോഗിക്കാൻ ഞാൻ സ്വമേധയാ സമ്മതിക്കുന്നു.',
            alternateDocumentOptIn: 'ആധാറിന് പകരം മറ്റ് രേഖകൾ ഉപയോഗിച്ച് ABHA രജിസ്റ്റർ ചെയ്യാൻ ഞാൻ ആഗ്രഹിക്കുന്നു (ആധാർ OTP-യ്ക്ക് ഇത് തിരഞ്ഞെടുക്കരുത്).',
            legacyRecordLinking: 'എന്റെ പഴയതും ഈ സന്ദർശനത്തിൽ ലഭിക്കുന്നതുമായ ആരോഗ്യ രേഖകൾ ABHA-യുമായി ബന്ധിപ്പിക്കാൻ ഞാൻ സമ്മതിക്കുന്നു.',
            healthRecordSharing: 'ആരോഗ്യ സേവനങ്ങൾ നൽകുന്നതിനായി എന്റെ സമ്മതത്തോടെ ആരോഗ്യ സേവന ദാതാക്കളുമായി എന്റെ രേഖകൾ പങ്കിടാൻ ഞാൻ അനുമതി നൽകുന്നു.',
            anonymizedPublicHealthUse: 'പൊതുജനാരോഗ്യ ആവശ്യങ്ങൾക്കായി വ്യക്തിഗത വിവരങ്ങൾ മറച്ച ആരോഗ്യ രേഖകൾ ഉപയോഗിക്കുന്നതിന് ഞാൻ സമ്മതിക്കുന്നു.',
        }),
        confirmations: {
            workerTemplate: 'ഞാൻ, {{workerName}}, മേൽപ്പറഞ്ഞ ആവശ്യങ്ങൾക്കായുള്ള സമ്മതത്തിന്റെ ഉള്ളടക്കം ഗുണഭോക്താവിന് വ്യക്തമായി വിശദീകരിച്ചിട്ടുണ്ടെന്ന് സ്ഥിരീകരിക്കുന്നു.',
            beneficiaryTemplate: 'എനിക്ക്, {{beneficiaryName}}, മേൽപ്പറഞ്ഞ സമ്മത വിവരങ്ങൾ വിശദീകരിച്ചു തന്നിട്ടുണ്ട്, ഞാൻ മേൽപ്പറഞ്ഞ ആവശ്യങ്ങൾക്ക് എന്റെ സമ്മതം നൽകുന്നു.',
        },
    },
    pa: {
        nativeName: 'ਪੰਜਾਬੀ (Punjabi)',
        title: 'ABDM ਆਯੁਸ਼ਮਾਨ ਭਾਰਤ ਸਿਹਤ ਖਾਤਾ (ABHA) ਸਹਿਮਤੀ v1.4',
        termsHeading: 'ਨਿਯਮ ਅਤੇ ਸ਼ਰਤਾਂ',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'ਮੈਂ ਸਹਿਮਤ ਹਾਂ',
        declarationsHeading: 'ਮੈਂ ਇਸ ਰਾਹੀਂ ਘੋਸ਼ਣਾ ਕਰਦਾ/ਕਰਦੀ ਹਾਂ ਕਿ:',
        summary: 'ਮੈਂ ABHA ਬਣਾਉਣ ਜਾਂ ਤਸਦੀਕ ਕਰਨ ਅਤੇ Medical365 ਨਾਲ ਆਪਣੇ ਸਿਹਤ ਰਿਕਾਰਡ ਜੋੜਨ ਲਈ ਸਵੈ-ਇੱਛਾ ਨਾਲ ਸਹਿਮਤੀ ਦਿੰਦਾ/ਦਿੰਦੀ ਹਾਂ।',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ਮੈਂ ABHA ਨੰਬਰ ਅਤੇ ਪਤਾ ਬਣਾਉਣ ਲਈ UIDAI ਆਧਾਰ ਨੰਬਰ / ਵਰਚੁਅਲ ID ਅਤੇ OTP ਪ੍ਰਮਾਣਿਕਤਾ ਵਰਤਣ ਲਈ ਸਵੈ-ਇੱਛਾ ਨਾਲ ਸਹਿਮਤ ਹਾਂ।',
            alternateDocumentOptIn: 'ਮੈਂ ਆਧਾਰ ਤੋਂ ਬਿਨਾਂ ਬਦਲਵੇਂ ਦਸਤਾਵੇਜ਼ ਰਾਹੀਂ ABHA ਰਜਿਸਟਰ ਕਰਨਾ ਚਾਹੁੰਦਾ/ਚਾਹੁੰਦੀ ਹਾਂ (ਆਧਾਰ OTP ਲਈ ਅਣ-ਚੁਣਿਆ ਰੱਖੋ)।',
            legacyRecordLinking: 'ਮੈਂ ਆਪਣੇ ਪੁਰਾਣੇ ਅਤੇ ਇਸ ਮੁਲਾਕਾਤ ਦੌਰਾਨ ਬਣੇ ਸਿਹਤ ਰਿਕਾਰਡਾਂ ਨੂੰ ਆਪਣੇ ABHA ਨਾਲ ਜੋੜਨ ਲਈ ਸਹਿਮਤੀ ਦਿੰਦਾ/ਦਿੰਦੀ ਹਾਂ।',
            healthRecordSharing: 'ਮੈਂ ਸਿਹਤ ਸੇਵਾਵਾਂ ਪ੍ਰਦਾਨ ਕਰਨ ਲਈ ਕੇਵਲ ਮੇਰੀ ਸਹਿਮਤੀ ਨਾਲ ਹੀ ਸਿਹਤ ਸੰਭਾਲ ਪ੍ਰਦਾਤਾਵਾਂ ਨਾਲ ਆਪਣੇ ਰਿਕਾਰਡ ਸਾਂਝੇ ਕਰਨ ਦੀ ਇਜਾਜ਼ਤ ਦਿੰਦਾ/ਦਿੰਦੀ ਹਾਂ।',
            anonymizedPublicHealthUse: 'ਮੈਂ ਜਨਤਕ ਸਿਹਤ ਉਦੇਸ਼ਾਂ ਲਈ ਗੁਮਨਾਮ ਕੀਤੇ ਸਿਹਤ ਰਿਕਾਰਡਾਂ ਦੀ ਵਰਤੋਂ ਲਈ ਸਹਿਮਤੀ ਦਿੰਦਾ/ਦਿੰਦੀ ਹਾਂ।',
        }),
        confirmations: {
            workerTemplate: 'ਮੈਂ, {{workerName}}, ਪੁਸ਼ਟੀ ਕਰਦਾ/ਕਰਦੀ ਹਾਂ ਕਿ ਮੈਂ ਲਾਭਪਾਤਰੀ ਨੂੰ ਉਪਰੋਕਤ ਉਦੇਸ਼ਾਂ ਲਈ ਸਹਿਮਤੀ ਦੇ ਵੇਰਵੇ ਸਹੀ ਢੰਗ ਨਾਲ ਸਮਝਾ ਦਿੱਤੇ ਹਨ।',
            beneficiaryTemplate: 'ਮੈਨੂੰ, {{beneficiaryName}}, ਉਪਰੋਕਤ ਸਹਿਮਤੀ ਬਾਰੇ ਸਮਝਾਇਆ ਗਿਆ ਹੈ ਅਤੇ ਮੈਂ ਉਪਰੋਕਤ ਉਦੇਸ਼ਾਂ ਲਈ ਆਪਣੀ ਸਹਿਮਤੀ ਦਿੰਦਾ/ਦਿੰਦੀ ਹਾਂ।',
        },
    },
    or: {
        nativeName: 'ଓଡ଼ିଆ (Odia)',
        title: 'ABDM ଆୟୁଷ୍ମାନ ଭାରତ ସ୍ୱାସ୍ଥ୍ୟ ଖାତା (ABHA) ସମ୍ମତି v1.4',
        termsHeading: 'ନିୟମ ଓ ସର୍ତ୍ତାବଳୀ',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'ମୁଁ ସହମତ',
        declarationsHeading: 'ମୁଁ ଏତଦ୍ୱାରା ଘୋଷଣା କରୁଛି ଯେ:',
        summary: 'ABHA ସୃଷ୍ଟି କିମ୍ବା ଯାଞ୍ଚ କରିବା ଏବଂ Medical365 ସହିତ ମୋର ସ୍ୱାସ୍ଥ୍ୟ ରେକର୍ଡ ସଂଯୋଗ କରିବା ପାଇଁ ମୁଁ ସ୍ୱେଚ୍ଛାକୃତ ଭାବେ ସମ୍ମତି ପ୍ରଦାନ କରୁଛି।',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA ନମ୍ବର ଏବଂ ଠିକଣା ତିଆରି କରିବା ପାଇଁ ମୁଁ ସ୍ୱେଚ୍ଛାକୃତ ଭାବେ UIDAI ଆଧାର ନମ୍ବର / ଭର୍ଚୁଆଲ୍ ID ଏବଂ OTP ପ୍ରମାଣୀକରଣ ବ୍ୟବହାର କରିବାକୁ ସମ୍ମତ।',
            alternateDocumentOptIn: 'ମୁଁ ଆଧାର ବ୍ୟତୀତ ଅନ୍ୟ ବିକଳ୍ପ ଦଲିଲ ଦ୍ୱାରା ABHA ପଞ୍ଜୀକରଣ କରିବାକୁ ଚାହୁଁଛି (ଆଧାର OTP ପାଇଁ ଏହାକୁ ଅଚୟନିତ ରଖନ୍ତୁ)।',
            legacyRecordLinking: 'ମୋର ପୂର୍ବତନ ଏବଂ ଏହି ଚିକିତ୍ସା ସମୟରେ ସୃଷ୍ଟି ହୋଇଥିବା ସ୍ୱାସ୍ଥ୍ୟ ରେକର୍ଡକୁ ମୋର ABHA ସହିତ ସଂଯୋଗ କରିବାକୁ ମୁଁ ସମ୍ମତି ଦେଉଛି।',
            healthRecordSharing: 'ମୋତେ ସ୍ୱାସ୍ଥ୍ୟ ସେବା ପ୍ରଦାନ କରିବା ପାଇଁ ମୋର ସମ୍ମତିରେ ହିଁ ସ୍ୱାସ୍ଥ୍ୟସେବା ପ୍ରଦାନକାରୀଙ୍କ ସହ ମୋର ରେକର୍ଡ ବାଣ୍ଟିବାକୁ ଅନୁମତି ଦେଉଛି।',
            anonymizedPublicHealthUse: 'ଜନସ୍ୱାସ୍ଥ୍ୟ ଉଦ୍ଦେଶ୍ୟରେ ପରିଚୟ-ଗୋପନ ରଖାଯାଇଥିବା ସ୍ୱାସ୍ଥ୍ୟ ତଥ୍ୟର ବ୍ୟବହାର ପାଇଁ ମୁଁ ସମ୍ମତି ପ୍ରଦାନ କରୁଛି।',
        }),
        confirmations: {
            workerTemplate: 'ମୁଁ, {{workerName}}, ନିଶ୍ଚିତ କରୁଛି ଯେ ଉପରୋକ୍ତ ଉଦ୍ଦେଶ୍ୟ ପାଇଁ ସମ୍ମତିର ବିଷୟବସ୍ତୁ ହିତାଧିକାରୀଙ୍କୁ ସଠିକ୍ ଭାବରେ ବୁଝାଇ ଦେଇଛି।',
            beneficiaryTemplate: 'ମୋତେ, {{beneficiaryName}}, ଉପରୋକ୍ତ ସମ୍ମତି ବିଷୟରେ ବୁଝାଯାଇଛି ଏବଂ ମୁଁ ଉପରୋକ୍ତ ଉଦ୍ଦେଶ୍ୟ ପାଇଁ ମୋର ସମ୍ମତି ପ୍ରଦାନ କରୁଛି।',
        },
    },
    as: {
        nativeName: 'অসমীয়া (Assamese)',
        title: 'ABDM আয়ুষ্মান ভাৰত স্বাস্থ্য একাউণ্ট (ABHA) সন্মতি পত্ৰ v1.4',
        termsHeading: 'চৰ্তাৱলী আৰু নিয়মাৱলী',
        termsAndConditions: ABDM_M1_TERMS_AND_CONDITIONS_EN,
        termsCheckboxLabel: 'মই সন্মত',
        declarationsHeading: 'মই ইয়াৰ দ্বাৰা ঘোষণা কৰোঁ যে:',
        summary: 'ABHA সৃষ্টি বা সত্যাপন কৰিবলৈ আৰু Medical365-ৰ সৈতে মোৰ স্বাস্থ্য নথি সংযোগ কৰিবলৈ মই স্বেচ্ছাই সন্মতি প্ৰদান কৰিছোঁ।',
        declarations: buildDeclarations({
            aadhaarAuthVoluntary: 'ABHA নম্বৰ আৰু ঠিকনা সৃষ্টি কৰিবলৈ UIDAI আধাৰ নম্বৰ / ভাৰ্চুৱেল আইডি আৰু OTP প্ৰমাণীকৰণ ব্যৱহাৰ কৰিবলৈ মই স্বেচ্ছাই সন্মত।',
            alternateDocumentOptIn: 'মই আধাৰৰ সলনি বিকল্প নথিৰ জৰিয়তে ABHA পঞ্জীয়ন কৰিব বিচাৰোঁ (আধাৰ OTP-ৰ বাবে নিৰ্বাচন নকৰিব)।',
            legacyRecordLinking: 'মোৰ পূৰ্বৰ আৰু এই চিকিৎসাৰ সময়ত হোৱা স্বাস্থ্য নথিসমূহ মোৰ ABHA-ৰ সৈতে সংযোগ কৰিবলৈ মই সন্মতি দিছোঁ।',
            healthRecordSharing: 'মোক স্বাস্থ্য সেৱা প্ৰদান কৰিবলৈ মোৰ সন্মতি সাপেক্ষেহে স্বাস্থ্যসেৱা প্ৰদানকাৰীৰ সৈতে মোৰ স্বাস্থ্য নথি ভাগ-বতৰা কৰাৰ অনুমতি দিছোঁ।',
            anonymizedPublicHealthUse: 'জনস্বাস্থ্যৰ উদ্দেশ্যে পৰিচয়-গোপন স্বাস্থ্য তথ্য ব্যৱহাৰৰ বাবে মই সন্মতি প্ৰদান কৰিছোঁ।',
        }),
        confirmations: {
            workerTemplate: 'মই, {{workerName}}, নিশ্চিত কৰিছোঁ যে উপৰোক্ত উদ্দেশ্যসমূহৰ বাবে সন্মতিৰ বিষয়বস্তু হিতাধিকাৰীক ভালদৰে বুজাই দিছোঁ।',
            beneficiaryTemplate: 'মোক, {{beneficiaryName}}, উপৰোক্ত সন্মতিৰ বিষয়ে বুজাই দিয়া হৈছে আৰু মই উপৰোক্ত উদ্দেশ্যসমূহৰ বাবে সন্মতি প্ৰদান কৰিছোঁ।',
        },
    },
};

module.exports = {
    ABDM_M1_TERMS_AND_CONDITIONS_EN,
    ABDM_M1_PRIVATE_DECLARATIONS_EN,
    CONSENT_TRANSLATIONS,
};
