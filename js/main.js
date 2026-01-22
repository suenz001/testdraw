// js/main.js
import { auth, db, initError } from './firebase-init.js';
import { signInWithEmailAndPassword, createUserWithEmailAndPassword, signInAnonymously, signOut, onAuthStateChanged, sendPasswordResetEmail, updateEmail, updatePassword, EmailAuthProvider, reauthenticateWithCredential } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { doc, getDoc, setDoc, addDoc, collection, query, where, orderBy, limit, onSnapshot, deleteDoc, updateDoc } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { DEFAULT_TIERS, ACHIEVEMENT_LIST } from './constants.js';

const Toast = Swal.mixin({
    toast: true, position: 'top-end', showConfirmButton: false, timer: 3000, timerProgressBar: true
});

if (initError) document.getElementById('loginError').innerText = "系統初始化失敗，請檢查設定";

let currentUser = null;
let isGuest = false;
let userRef = null;
// 監聽器變數
let unsubscribePosts = null; 
let unsubscribeRequests = null;
let unsubscribeMarket = null;
let unsubscribeMyReqs = null;

let masterData = {
    currentIdx: 0,
    settings: {
        dailyInterest: 0.02, interestHour: 20, fixedDepositRate: 0.06, fixedDepositDays: 30,
        gachaCost: 100, adminPin: null,
        pityRareThreshold: 10, pityLegendaryThreshold: 100, pityBigTarget: 5, prizeScope: 'global',
        enableBuffs: true,
        allowFriendMarket: true // 新增：家長控制開關
    },
    tiers: JSON.parse(JSON.stringify(DEFAULT_TIERS)),
    children: [],
    // friends 已移除，改為存在 children 內
};

let data = null; 
let currentDisplayedScore = 0;
let currentSocialBadge = '😊';

// === 輔助函數 ===
function createNewChildData() {
    return { 
        score: 0, bag: [], history: [], achievements: [], 
        pityRare: 0, pityLegendary: 0, lastLoginDate: "", deposits: [], statDepositDays: 0,
        friends: [], // 新增：每個小孩獨立的好友名單 [{uid, childIdx, name}, ...]
        tiers: JSON.parse(JSON.stringify(DEFAULT_TIERS)) 
    };
}

function getBuffedSettings() {
    let settings = { ...masterData.settings };
    let buffs = {
        effectiveCost: settings.gachaCost,
        effectivePityLeg: settings.pityLegendaryThreshold,
        effectiveDailyRate: settings.dailyInterest,
        effectiveFixedRate: settings.fixedDepositRate,
        isGolden: false
    };

    if (!masterData.settings.enableBuffs || !data || !data.achievements) return buffs;

    if (data.achievements.includes('gacha_king')) buffs.effectiveCost = Math.floor(settings.gachaCost * 0.95);
    if (data.achievements.includes('bad_luck')) buffs.effectivePityLeg = Math.floor(settings.pityLegendaryThreshold * 0.90);
    if (data.achievements.includes('saver_5')) buffs.effectiveDailyRate = parseFloat((settings.dailyInterest * 1.1).toFixed(4));
    if (data.achievements.includes('rich_5000')) buffs.effectiveFixedRate = parseFloat((settings.fixedDepositRate * 1.08).toFixed(4));
    if (data.achievements.includes('lucky_leg')) buffs.isGolden = true;

    return buffs;
}

function getCurrentTiers() {
    if (masterData.settings.prizeScope === 'individual') {
        if (!data.tiers) data.tiers = JSON.parse(JSON.stringify(masterData.tiers));
        return data.tiers;
    }
    return masterData.tiers;
}

// === 資料讀寫邏輯 ===
async function loadDataFromCloud() {
    try { 
        const snap = await getDoc(userRef); 
        const cloudData = snap.exists() ? snap.data() : null;
        
        if (cloudData && cloudData.children) {
            masterData = cloudData;
            // 補丁：確保新欄位存在
            if(!masterData.settings.pityRareThreshold) masterData.settings.pityRareThreshold = 10;
            if(masterData.settings.allowFriendMarket === undefined) masterData.settings.allowFriendMarket = true;
            
            // 遷移舊好友資料 (如果有的話，雖然之前版本可能沒存到什麼)
            // 確保每個小孩都有 friends 陣列
            masterData.children.forEach(child => {
                if (!child.data.friends) child.data.friends = [];
            });
            
        } else if (cloudData && cloudData.score !== undefined) {
            // 舊版單人資料遷移
            let oldData = { ...cloudData };
            delete oldData.tiers;
            masterData.tiers = cloudData.tiers || JSON.parse(JSON.stringify(DEFAULT_TIERS));
            masterData.settings = { dailyInterest: 0.02, interestHour: 20, fixedDepositRate: 0.06, fixedDepositDays: 30, gachaCost: 100, enableBuffs: true, allowFriendMarket: true };
            masterData.children = [{ name: "寶貝1", data: oldData }];
            masterData.children[0].data.tiers = JSON.parse(JSON.stringify(masterData.tiers));
            masterData.children[0].data.friends = [];
        } else {
            // 全新帳號
            masterData.children = [{ name: "寶貝1", data: createNewChildData() }];
            masterData.settings.interestHour = 20;
            masterData.settings.gachaCost = 100;
            masterData.settings.enableBuffs = true;
            masterData.settings.allowFriendMarket = true;
        }
        
        switchChild(masterData.currentIdx);
        saveData(); 
        checkAchievements(); 
        
        // 重新啟動監聽器 (因為切換小孩會影響監聽條件)
        startSocialListeners();
        checkMySales();
    }
    catch (e) { console.error(e); Swal.fire('讀取失敗', e.message, 'error'); }
}

function saveData() {
    masterData.settings.dailyInterest = parseFloat(masterData.settings.dailyInterest.toFixed(4));
    masterData.lastLoginDate = new Date().toISOString(); 

    if (currentUser) { 
        masterData.email = currentUser.isAnonymous ? `👻 遊客 (ID:${currentUser.uid.slice(0,5)})` : currentUser.email;
        setDoc(userRef, masterData).then(()=>updateUI()); 
    }
}

// === 社交與市集監聽器 (核心) ===
function startSocialListeners() {
    // 先取消舊的監聽
    if(unsubscribePosts) unsubscribePosts();
    if(unsubscribeRequests) unsubscribeRequests();
    if(unsubscribeMarket) unsubscribeMarket();
    if(unsubscribeMyReqs) unsubscribeMyReqs();

    // 1. 監聽留言板 (最新的 30 則)
    const qPosts = query(collection(db, "posts"), orderBy("timestamp", "desc"), limit(30));
    unsubscribePosts = onSnapshot(qPosts, (snapshot) => {
        const postList = document.getElementById('postList');
        if(!postList) return;
        if (snapshot.empty) { postList.innerHTML = '<div style="text-align:center; color:#999; padding:20px;">還沒有人留言，快來搶頭香！</div>'; return; }
        
        let html = '';
        snapshot.forEach(doc => {
            const p = doc.data();
            const postId = doc.id; // 取得文件 ID 用於刪除
            // 判斷是否為「我」(當前小孩)
            const isMe = (p.authorUid === currentUser.uid && p.authorChildIdx === masterData.currentIdx);
            
            // 判斷是否為好友 (檢查當前小孩的好友清單)
            // 好友資料結構: { uid: '...', childIdx: 0, name: '...' }
            const isFriend = data.friends.some(f => f.uid === p.authorUid && f.childIdx === p.authorChildIdx);
            
            const dateStr = new Date(p.timestamp).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
            const displayId = p.authorUid.slice(0, 5); // ID 前5碼

            // 決定按鈕狀態
            let actionHtml = '';
            if (isMe) {
                // 如果是自己，顯示刪除按鈕 (放在左側)
                actionHtml = `<button class="btn-delete-post" onclick="deletePost('${postId}')">🗑️ 刪除</button>`;
            } else {
                // 如果不是自己
                if (isFriend) {
                    actionHtml = `<button class="btn-add-friend disabled">已是好友</button>`;
                } else {
                    // 加好友需傳入對方的 uid 和 childIdx
                    actionHtml = `<button class="btn-add-friend" onclick="onPostClick('${p.authorUid}', ${p.authorChildIdx}, '${p.authorName}')">+ 加好友</button>`;
                }
            }

            html += `
                <div class="post-card">
                    <div class="post-header">
                        <div class="post-author" onclick="${!isMe && !isFriend ? `onPostClick('${p.authorUid}', ${p.authorChildIdx}, '${p.authorName}')` : ''}">
                            <span style="font-size:1.2rem;">${p.badgeIcon || '😊'}</span> 
                            ${p.authorName} 
                            <span class="post-id">#${displayId}</span>
                        </div>
                        <div class="post-time">${dateStr}</div>
                    </div>
                    <div class="post-content">${p.content}</div>
                    <div class="post-actions">${actionHtml}</div>
                </div>`;
        });
        postList.innerHTML = html;
    });

    // 2. 監聽好友邀請 (別人寄給「當前小孩」的)
    // 條件：toUid == 我 AND toChildIdx == 我
    const qReqs = query(
        collection(db, "friend_requests"), 
        where("toUid", "==", currentUser.uid), 
        where("toChildIdx", "==", masterData.currentIdx), 
        where("status", "==", "pending")
    );
    unsubscribeRequests = onSnapshot(qReqs, (snapshot) => {
        const alertBox = document.getElementById('friendReqAlert');
        if(!alertBox) return;
        if (!snapshot.empty) {
            alertBox.style.display = 'flex';
            window.pendingRequests = [];
            snapshot.forEach(doc => window.pendingRequests.push({id: doc.id, ...doc.data()}));
        } else {
            alertBox.style.display = 'none';
            window.pendingRequests = [];
        }
    });
    
    // 3. 監聽市集 (雲端全域)
    const qMarket = query(collection(db, "market_items"), where("status", "==", "active"), limit(50));
    unsubscribeMarket = onSnapshot(qMarket, (snapshot) => {
        const list = document.getElementById('marketList');
        const empty = document.getElementById('marketEmpty');
        if(!list) return;

        let html = '';
        let count = 0;
        const allowFriendMarket = masterData.settings.allowFriendMarket !== false; // 預設 true
        
        snapshot.forEach(doc => {
            const item = doc.data();
            
            // 判斷是否為「我」(當前小孩)
            const isMe = (item.sellerUid === currentUser.uid && item.sellerChildIdx === masterData.currentIdx);
            
            // 判斷賣家是否為好友 (當前小孩的好友)
            const isFriend = data.friends.some(f => f.uid === item.sellerUid && f.childIdx === item.sellerChildIdx);

            // 顯示條件：
            // 1. 是我自己賣的
            // 2. 或者是好友賣的 AND 家長允許看好友市集
            if (isMe || (isFriend && allowFriendMarket)) {
                count++;
                
                const btnHtml = isMe 
                    ? `<button class="btn-cancel-sell" onclick="cancelSellItem('${doc.id}')">下架</button>`
                    : `<button class="btn-buy" onclick="buyItem('${doc.id}', ${item.price}, '${item.itemData.reward}')" ${data.score < item.price ? 'disabled' : ''}>購買</button>`;
                
                html += `
                <div class="market-item" style="border-left-color: ${item.itemData.color}">
                    <div class="market-header">
                        <div>
                            <div class="market-title">${item.itemData.reward}</div>
                            <span class="market-tag" style="background:${item.itemData.color}">${item.itemData.tierName}</span>
                        </div>
                        <div class="market-price">${item.price}<small>點</small></div>
                    </div>
                    <div class="market-seller">賣家：${item.sellerName} ${isMe ? '(我)' : ''}</div>
                    <div class="market-actions">${btnHtml}</div>
                </div>`;
            }
        });

        if (count === 0) { list.innerHTML = ''; empty.style.display = 'block'; }
        else { list.innerHTML = html; empty.style.display = 'none'; }
    });
    
    // 4. 監聽我的好友邀請是否被接受
    const qAcc = query(
        collection(db, "friend_requests"), 
        where("fromUid", "==", currentUser.uid), 
        where("fromChildIdx", "==", masterData.currentIdx), 
        where("status", "==", "accepted")
    );
    unsubscribeMyReqs = onSnapshot(qAcc, (snapshot) => {
        snapshot.forEach(d => {
            const req = d.data();
            // 將對方加入我的好友名單 (避免重複)
            const exists = data.friends.some(f => f.uid === req.toUid && f.childIdx === req.toChildIdx);
            if (!exists) {
                // 注意：這裡我們不知道對方的名字 (因為 request 只有 toUid)，
                // 但我們在發送 request 時並沒有存對方的名字 (這是一個小缺陷)。
                // 為了修復，我們假設在邀請時我們知道對方是誰，或者我們這裡只存 ID。
                // *改進*: 我們在加好友當下無法得知對方最新名字，暫時存 "好友 (ID)"
                // 或者更聰明的方法：accepted 的 request 應該由對方寫入「他的名字」到一個欄位 `toName` (如果可以的話)
                // 這裡簡單處理：顯示 ID
                data.friends.push({ 
                    uid: req.toUid, 
                    childIdx: req.toChildIdx, 
                    name: `好友 (${req.toUid.slice(0,5)})` // 暫時名稱
                });
                saveData();
                Swal.fire('好友通知', `對方同意了你的邀請！`, 'success');
                renderFriendList();
            }
            deleteDoc(doc(db, "friend_requests", d.id)); // 閱後即焚
        });
    });
}

// === 社交功能：留言板 & 好友 ===
function selectSocialBadge() {
    const unlocked = ACHIEVEMENT_LIST.filter(ach => data.achievements.includes(ach.id));
    if (unlocked.length === 0) return Swal.fire('還沒有徽章', '快去解鎖成就吧！', 'info');

    let html = unlocked.map(ach => 
        `<div class="badge-option" onclick="setSocialBadge('${ach.icon}')">${ach.icon}</div>`
    ).join('');
    
    Swal.fire({ title: '選擇顯示徽章', html: `<div class="badge-select-grid">${html}</div>`, showConfirmButton: false });
}
window.setSocialBadge = function(icon) {
    currentSocialBadge = icon;
    document.getElementById('mySocialBadge').innerText = icon;
    Swal.close();
}

function submitPost() {
    const input = document.getElementById('postInput');
    const content = input.value.trim();
    if (!content) return Swal.fire('請輸入內容', '', 'warning');
    
    const childName = masterData.children[masterData.currentIdx].name;

    addDoc(collection(db, "posts"), {
        content: content,
        authorName: childName,
        authorUid: currentUser.uid,
        authorChildIdx: masterData.currentIdx, // 記錄是哪個小孩
        badgeIcon: currentSocialBadge,
        timestamp: Date.now()
    }).then(() => {
        input.value = '';
        Toast.fire({ icon: 'success', title: '留言已發送' });
    }).catch(e => Swal.fire('發送失敗', e.message, 'error'));
}

function deletePost(postId) {
    Swal.fire({
        title: '刪除留言？',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#d33',
        confirmButtonText: '刪除'
    }).then((result) => {
        if (result.isConfirmed) {
            deleteDoc(doc(db, "posts", postId))
                .then(() => Toast.fire({ icon: 'success', title: '已刪除' }))
                .catch(e => Swal.fire('錯誤', e.message, 'error'));
        }
    });
}

function onPostClick(uid, childIdx, name) {
    // 檢查是否已是好友
    const exists = data.friends.some(f => f.uid === uid && f.childIdx === childIdx);
    if (exists) return Swal.fire('你們已經是朋友囉', '', 'info');

    Swal.fire({
        title: `想跟 ${name} 當朋友嗎？`,
        input: 'text',
        inputLabel: '傳送打招呼訊息',
        inputValue: '很高興認識你，想跟你做朋友！',
        showCancelButton: true,
        confirmButtonText: '送出邀請 💌'
    }).then((result) => {
        if (result.isConfirmed && result.value) {
            sendFriendRequest(uid, childIdx, result.value);
        }
    });
}

function sendFriendRequest(targetUid, targetChildIdx, msg) {
    const myName = masterData.children[masterData.currentIdx].name;
    addDoc(collection(db, "friend_requests"), {
        fromUid: currentUser.uid,
        fromChildIdx: masterData.currentIdx, // 我是誰
        fromName: myName,
        toUid: targetUid,
        toChildIdx: targetChildIdx, // 對方是誰
        message: msg,
        status: 'pending',
        timestamp: Date.now()
    }).then(() => Swal.fire('邀請已送出', '等待對方確認中...', 'success'));
}

function showFriendRequests() {
    if (!window.pendingRequests || window.pendingRequests.length === 0) return;
    const req = window.pendingRequests[0];
    
    Swal.fire({
        title: '好友邀請 💌',
        html: `<p><strong>${req.fromName}</strong> 想加你好友</p><p>"${req.message}"</p>`,
        showDenyButton: true,
        confirmButtonText: '✅ 同意',
        denyButtonText: '❌ 婉拒'
    }).then((result) => {
        if (result.isConfirmed) {
            acceptFriend(req);
        } else if (result.isDenied) {
            deleteDoc(doc(db, "friend_requests", req.id));
        }
    });
}

async function acceptFriend(req) {
    // 1. 將對方加入「當前小孩」的好友名單
    // 檢查重複
    const exists = data.friends.some(f => f.uid === req.fromUid && f.childIdx === req.fromChildIdx);
    if (!exists) {
        data.friends.push({
            uid: req.fromUid,
            childIdx: req.fromChildIdx,
            name: req.fromName
        });
        saveData();
    }
    
    // 2. 更新邀請狀態為 accepted，讓對方也能收到通知並加入我
    await updateDoc(doc(db, "friend_requests", req.id), { status: 'accepted' });
    
    Swal.fire('已成為好友！', '現在可以在市集看到他的東西了', 'success');
    renderFriendList();
}

function renderFriendList() {
    const div = document.getElementById('myFriendList');
    if (!div) return;
    
    if (!data.friends || data.friends.length === 0) {
        div.innerHTML = '<span style="font-size:0.8rem; color:#aaa;">還沒有好友，去留言板交朋友吧！</span>';
        return;
    }
    
    // 顯示好友晶片
    let html = '';
    data.friends.forEach(f => {
        // 顯示 名稱 + ID後5碼
        const shortId = f.uid.slice(0, 5);
        html += `<div class="friend-chip"><span>${f.name}</span><small>#${shortId}</small></div>`;
    });
    
    div.innerHTML = html;
}

// === 市集 (Market) ===
function startSellItem(bagIdx) {
    const item = data.bag[bagIdx];
    Swal.fire({
        title: '拍賣上架',
        text: '上架後，你自己和好友都能看到喔！',
        input: 'number',
        inputAttributes: { min: 1, step: 1 },
        showCancelButton: true
    }).then((res) => {
        if(res.isConfirmed && res.value) {
            const price = parseInt(res.value);
            if(price<=0) return Swal.fire('錯誤', '價格必須大於 0', 'error');
            const tax = Math.floor(price*0.1);
            
            Swal.fire({ 
                title:`確認售價 ${price}`, 
                html: `手續費 (10%)：<b style="color:red">-${tax}</b><br>實拿：<b style="color:#00b894">${price-tax}</b>`, 
                icon:'warning', 
                showCancelButton:true, 
                confirmButtonText:'確認上架' 
            }).then((c)=>{
                if(c.isConfirmed) {
                    addDoc(collection(db, "market_items"), {
                        sellerUid: currentUser.uid,
                        sellerName: masterData.children[masterData.currentIdx].name,
                        sellerChildIdx: masterData.currentIdx, // 區分小孩
                        price: price,
                        itemData: item,
                        status: 'active',
                        timestamp: Date.now()
                    });
                    
                    data.bag.splice(bagIdx, 1);
                    saveData();
                    Swal.fire('上架成功', '', 'success');
                }
            });
        }
    });
}

function cancelSellItem(docId) {
    updateDoc(doc(db, "market_items", docId), { status: 'cancelled' });
}

async function buyItem(docId, price, rewardName) {
    if(data.score < price) return Swal.fire('點數不足', '快去存錢吧', 'error');
    
    try {
        const itemRef = doc(db, "market_items", docId);
        const itemSnap = await getDoc(itemRef);
        
        if(!itemSnap.exists() || itemSnap.data().status !== 'active') {
            return Swal.fire('來晚了', '商品已被買走或下架', 'error');
        }
        
        const itemData = itemSnap.data().itemData;
        
        await updateDoc(itemRef, {
            status: 'sold',
            buyerUid: currentUser.uid // 買家資訊可簡單紀錄，主要在前端扣款
        });
        
        data.score -= price;
        data.bag.unshift(itemData);
        data.history.push({ date: new Date().toLocaleDateString(), reason: `購買: ${rewardName}`, amount: -price });
        saveData();
        
        Swal.fire('購買成功', '商品已放入背包', 'success');
        
    } catch(e) {
        console.error(e);
        Swal.fire('交易失敗', e.message, 'error');
    }
}

function checkMySales() {
    // 1. 檢查賣出的 (領錢) - 條件：sellerUid == 我 AND sellerChildIdx == 我
    // 這裡我們查詢所有「我的 UID」賣出的，然後在迴圈內判斷 childIdx 分發錢
    const qSold = query(collection(db, "market_items"), where("sellerUid", "==", currentUser.uid), where("status", "==", "sold"));
    
    // 注意：這裡只會觸發一次性的檢查，若要即時收到通知，可以保留 onSnapshot
    // 為了效能，這裡保留 onSnapshot
    onSnapshot(qSold, (snap) => {
        snap.forEach(d => {
            const item = d.data();
            const tax = Math.floor(item.price * 0.1);
            const profit = item.price - tax;
            
            const childIdx = item.sellerChildIdx || 0;
            
            // 只有當 masterData 載入完成且有該小孩資料時才處理
            if(masterData.children[childIdx]) {
                masterData.children[childIdx].data.score += profit;
                masterData.children[childIdx].data.history.push({ date: new Date().toLocaleDateString(), reason: `拍賣售出: ${item.itemData.reward}`, amount: profit });
                
                // 如果剛好是當前小孩，跳通知
                if(childIdx === masterData.currentIdx) {
                    Toast.fire({ icon: 'success', title: `商品售出！獲得 ${profit} 點` });
                    // 如果當前介面顯示分數，需要更新 UI
                    if(document.getElementById('scoreDisplay')) document.getElementById('scoreDisplay').innerText = data.score;
                }
            }
            
            deleteDoc(doc(db, "market_items", d.id)); // 領完刪除
            saveData();
        });
    });

    // 2. 檢查退回的 (下架)
    const qCancel = query(collection(db, "market_items"), where("sellerUid", "==", currentUser.uid), where("status", "==", "cancelled"));
    onSnapshot(qCancel, (snap) => {
        snap.forEach(d => {
            const item = d.data();
            const childIdx = item.sellerChildIdx || 0;
            
            if(masterData.children[childIdx]) {
                masterData.children[childIdx].data.bag.unshift(item.itemData);
                if(childIdx === masterData.currentIdx) {
                    Toast.fire({ icon: 'info', title: '商品已退回背包' });
                    // 更新背包 UI (如果在背包頁)
                    if(document.getElementById('tab-bag').classList.contains('active')) updateUI();
                }
            }
            deleteDoc(doc(db, "market_items", d.id)); // 退完刪除
            saveData();
        });
    });
}

// === Auth & UI 基本邏輯 (保持不變) ===
const loginOverlay = document.getElementById('loginOverlay');
const loadingMsg = document.getElementById('loadingMsg');
const errorMsg = document.getElementById('loginError');

function handleAuthError(error) {
    loadingMsg.style.display = 'none';
    Swal.fire({ icon: 'error', title: '登入失敗', text: error.message });
}

document.getElementById('btnLogin').addEventListener('click', () => {
    const email = document.getElementById('emailInput').value; const password = document.getElementById('passwordInput').value;
    if(!email || !password) return; loadingMsg.style.display = 'block';
    signInWithEmailAndPassword(auth, email, password).then(()=>{ Toast.fire({ icon: 'success', title: '登入成功' }); }).catch(handleAuthError);
});
document.getElementById('btnRegister').addEventListener('click', () => {
    const email = document.getElementById('emailInput').value; const password = document.getElementById('passwordInput').value;
    if(!email || !password) return; loadingMsg.style.display = 'block';
    createUserWithEmailAndPassword(auth, email, password).then(() => { Swal.fire('註冊成功！', '', 'success'); }).catch(handleAuthError);
});
document.getElementById('btnForgotPassword').addEventListener('click', () => {
    const email = document.getElementById('emailInput').value;
    if(!email) return; loadingMsg.style.display = 'block';
    sendPasswordResetEmail(auth, email).then(() => { loadingMsg.style.display = 'none'; Swal.fire('已寄出', '', 'success'); }).catch(handleAuthError);
});
document.getElementById('btnGuest').addEventListener('click', () => {
    loadingMsg.style.display = 'block';
    signInAnonymously(auth).catch((error) => { handleAuthError(error); Swal.fire('注意', '請確認 Firebase 後台已開啟匿名登入', 'warning'); });
});
document.getElementById('btnLogout').addEventListener('click', () => {
    Swal.fire({ title: '登出？', icon: 'question', showCancelButton: true }).then((r) => { if (r.isConfirmed) signOut(auth).then(() => location.reload()); });
});

onAuthStateChanged(auth, async (user) => {
    if (user) {
        currentUser = user;
        userRef = doc(db, "users", user.uid);
        isGuest = user.isAnonymous;
        document.getElementById('userEmail').innerText = isGuest ? `👻 遊客 (${user.uid.slice(0,5)})` : user.email;
        loginOverlay.style.display = 'none';
        await loadDataFromCloud();
        setInterval(updateTimerAndDeposits, 1000);
    } else {
        loginOverlay.style.display = 'flex';
        loadingMsg.style.display = 'none';
    }
});

let currentPinInput = "";
let pinContext = 'login'; 

function switchChild(idx) {
    if(idx < 0 || idx >= masterData.children.length) idx = 0;
    masterData.currentIdx = idx;
    data = masterData.children[idx].data;
    document.getElementById('childSwitcher').innerText = masterData.children[idx].name + " ▼";
    document.getElementById("childDropdown").innerHTML = masterData.children.map((c, i) => `<div onclick="switchChild(${i})">${c.name} ${i === masterData.currentIdx ? '✔' : ''}</div>`).join('');
    currentDisplayedScore = data.score;
    document.getElementById('scoreDisplay').innerText = data.score;
    checkDailyInterest();
    updateUI();
    
    // 切換小孩後，重新啟動監聽器以更新好友/市集/留言權限
    startSocialListeners();
}

function switchTab(id) {
    if(id === 'tab-admin' && masterData.settings.adminPin) {
        pinContext = 'login';
        document.getElementById('pinTitle').innerText = "請輸入家長密碼";
        document.getElementById('pinModal').style.display = 'flex';
        currentPinInput = "";
        updatePinDisplay();
        return;
    }
    performSwitchTab(id);
}

function performSwitchTab(id) {
    document.querySelectorAll('.section').forEach(d => d.classList.remove('active'));
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    document.getElementById(id).classList.add('active');
    
    const buttons = document.querySelectorAll('.nav-btn');
    const tabs = ['tab-gacha', 'tab-bag', 'tab-social', 'tab-market', 'tab-bank', 'tab-admin'];
    const idx = tabs.indexOf(id);
    if(idx !== -1 && buttons[idx]) buttons[idx].classList.add('active');
    
    if(id === 'tab-social') renderFriendList();
}

function updateUI() {
    if (currentDisplayedScore !== data.score) {
        animateScore(currentDisplayedScore, data.score, 1000);
        currentDisplayedScore = data.score;
    } else {
        document.getElementById('scoreDisplay').innerText = data.score;
    }

    const buffs = getBuffedSettings();
    document.getElementById('dispDailyRate').innerHTML = (buffs.effectiveDailyRate*100).toFixed(2) + '%';
    document.getElementById('dispFixedRate').innerHTML = (buffs.effectiveFixedRate*100).toFixed(2) + '%';
    
    const est = Math.floor(data.score * buffs.effectiveDailyRate);
    document.getElementById('estInterestVal').innerText = est;
    document.getElementById('estInterestFormula').innerText = `(目前點數 ${data.score} × 利率 ${buffs.effectiveDailyRate.toFixed(4)} = ${est})`;

    document.getElementById('limitRare').innerText = masterData.settings.pityRareThreshold;
    document.getElementById('limitLeg').innerText = buffs.effectivePityLeg;
    document.getElementById('pityRareDisp').innerText = data.pityRare;
    document.getElementById('pityLegDisp').innerText = data.pityLegendary;

    const btn = document.getElementById('btnDraw');
    const cost = buffs.effectiveCost;
    btn.innerText = `啟動轉盤 (-${cost}點)`;
    if (data.score < cost) { btn.disabled = true; btn.innerText += " (點數不足)"; } else btn.disabled = false;

    const bagList = document.getElementById('bagList'); bagList.innerHTML = '';
    if (data.bag.length === 0) document.getElementById('bagEmpty').style.display = 'block';
    else {
        document.getElementById('bagEmpty').style.display = 'none';
        data.bag.forEach((item, idx) => {
            const div = document.createElement('div'); div.className = 'list-item'; div.style.borderLeftColor = item.color;
            div.innerHTML = `<div><small style="color:${item.color};font-weight:bold;">${item.tierName}</small><br><span>${item.reward}</span></div>
            <div><button class="btn-sell" onclick="startSellItem(${idx})">💰 拍賣</button><button class="btn-use" onclick="useItem(${idx})">使用</button></div>`;
            bagList.appendChild(div);
        });
    }
    
    const histList = document.getElementById('historyList');
    histList.innerHTML = data.history.slice().reverse().map(h => `<div style="border-bottom:1px solid #eee; padding:8px 0;">${h.date} - ${h.reason} <span style="float:right; font-weight:bold; color:${h.amount>0?'#00b894':'#e17055'}">${h.amount}</span></div>`).join('');
    
    updateTimerAndDeposits();
}

function animateScore(start, end, duration) {
    if (start === end) return;
    const range = end - start;
    const minTimer = 50;
    let stepTime = Math.max(Math.abs(Math.floor(duration / range)), minTimer);
    let timer = setInterval(() => {
        if(Math.abs(currentDisplayedScore - end) < 2) { currentDisplayedScore = end; clearInterval(timer); }
        else currentDisplayedScore += (end - currentDisplayedScore) * 0.2;
        document.getElementById('scoreDisplay').innerText = Math.round(currentDisplayedScore);
    }, 50);
}

// === 遊戲核心：抽獎 ===
function startGacha() {
    const buffs = getBuffedSettings();
    const cost = buffs.effectiveCost;
    if (data.score < cost) return;
    if (masterData.settings.prizeScope === 'individual' && !data.tiers) data.tiers = JSON.parse(JSON.stringify(masterData.tiers));
    if (buffs.isGolden) document.body.classList.add('golden-mode');

    let audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    function playBeep(f,t,d){let o=audioCtx.createOscillator();let g=audioCtx.createGain();o.type=t;o.frequency.setValueAtTime(f,audioCtx.currentTime);g.gain.setValueAtTime(0.05,audioCtx.currentTime);g.gain.exponentialRampToValueAtTime(0.001,audioCtx.currentTime+d);o.connect(g);g.connect(audioCtx.destination);o.start();o.stop(audioCtx.currentTime+d);}
    
    data.score -= cost; 
    const now = new Date(); const d = `${now.getMonth()+1}/${now.getDate()} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
    data.history.push({ date: d, reason: '參加抽獎', amount: -cost });

    const tiersSource = getCurrentTiers();
    let rand = Math.random() * 100;
    let cumulative = 0;
    let resultTier = tiersSource[0];
    const pityLegLimit = buffs.effectivePityLeg;
    const pityRareLimit = masterData.settings.pityRareThreshold;

    if (data.pityLegendary >= (pityLegLimit - 1)) {
        resultTier = (masterData.settings.pityBigTarget == 4) ? ((Math.random() > 0.5) ? tiersSource[4] : tiersSource[5]) : tiersSource[5];
    } else if (data.pityRare >= (pityRareLimit - 1)) { resultTier = tiersSource[2]; } 
    else {
        for (let t of tiersSource) {
            cumulative += t.chance;
            if (rand <= cumulative) { resultTier = t; break; }
        }
    }

    if (resultTier.index === 5) { data.pityLegendary = 0; data.pityRare = 0; }
    else if (resultTier.index >= 2) { data.pityRare = 0; data.pityLegendary++; }
    else { data.pityRare++; data.pityLegendary++; }
    saveData();
    
    const btnDraw = document.getElementById('btnDraw');
    const finalResult = document.getElementById('finalResult');
    btnDraw.disabled = true;
    finalResult.innerHTML = '<span style="color:#999; font-size:1.5rem">🎰 轉動中...</span>';
    
    let currentIdx = 0; const totalLoops = 5; 
    const boxes = document.querySelectorAll('.roulette-box');
    let speed = 40; let stepCount = 0; let totalSteps = (totalLoops * 6) + resultTier.index; 
    
    function step() {
        boxes.forEach(b => b.classList.remove('active'));
        document.getElementById(`box-${currentIdx}`).classList.add('active');
        playBeep(800, 'square', 0.03);
        if (stepCount >= totalSteps) {
            playBeep(600, 'sine', 0.1); 
            let finalReward = "銘謝惠顧";
            if (resultTier.rewards && resultTier.rewards.length > 0) finalReward = resultTier.rewards[Math.floor(Math.random() * resultTier.rewards.length)];
            finalResult.innerHTML = `<h2 style="color:${resultTier.color}">${resultTier.name}級獎勵！</h2><p style="font-weight:bold; font-size:1.3rem; color:#333;">${finalReward}</p>`;
            data.bag.unshift({ tierName: resultTier.name, color: resultTier.color, reward: finalReward, id: Date.now() });
            saveData();
            btnDraw.disabled = false; updateUI();
            if (resultTier.index >= 2) fireConfetti();
            document.body.classList.remove('golden-mode');
            checkAchievements();
            Swal.fire({ title: `${resultTier.name}級獎勵！`, text: finalReward, color: resultTier.color, icon: resultTier.index >= 4 ? 'success' : (resultTier.index >= 2 ? 'info' : undefined), confirmButtonText: '太棒了！', confirmButtonColor: resultTier.color, backdrop: `rgba(0,0,123,0.4)` });
            return;
        }
        stepCount++; currentIdx++; if (currentIdx >= 6) currentIdx = 0;
        let remainingSteps = totalSteps - stepCount;
        if (remainingSteps < 8) speed += (10 - remainingSteps) * 20; else if (speed > 40) speed = 40;
        setTimeout(step, speed);
    }
    step();
}

function useItem(idx) {
    const item = data.bag[idx]; 
    Swal.fire({ title: '確定使用？', html: `使用：<b style="color:${item.color}">${item.reward}</b>`, icon: 'question', showCancelButton: true }).then((result) => {
        if (result.isConfirmed) {
            const match = item.reward.match(/增加點數(\d+)點/);
            if (match) { 
                const p = parseInt(match[1]); data.score += p; 
                data.history.push({ date: new Date().toLocaleDateString(), reason: `使用: ${item.reward}`, amount: p });
                Swal.fire('效果發動', `🎊 已增加 ${p} 點！`, 'success'); 
            } else {
                data.history.push({ date: new Date().toLocaleDateString(), reason: `使用: ${item.reward}`, amount: 0 });
                Swal.fire('已使用', '記得去找爸爸媽媽兌換喔！', 'success');
            }
            data.bag.splice(idx, 1); saveData();
        }
    });
}

function addPoints() {
    const r = document.getElementById('reasonIn').value, p = parseInt(document.getElementById('pointsIn').value);
    if(!r || !p) return Swal.fire('提示', "請輸入", 'info');
    data.score += p; 
    data.history.push({ date: new Date().toLocaleDateString(), reason: r, amount: p });
    saveData(); checkAchievements(); 
    Toast.fire({ icon: 'success', title: p >= 0 ? '點數已發放' : '點數已扣除' });
    document.getElementById('reasonIn').value = '';
}

// === 管理功能 ===
function openSettings() {
    document.getElementById('settingsModal').style.display = 'block';
    document.getElementById('setDailyRate').value = masterData.settings.dailyInterest;
    document.getElementById('setInterestHour').value = masterData.settings.interestHour;
    document.getElementById('setFixedRate').value = masterData.settings.fixedDepositRate;
    document.getElementById('setFixedDays').value = masterData.settings.fixedDepositDays;
    document.getElementById('setPityRare').value = masterData.settings.pityRareThreshold;
    document.getElementById('setPityLeg').value = masterData.settings.pityLegendaryThreshold;
    document.getElementById('setPityTarget').value = masterData.settings.pityBigTarget || 5;
    document.getElementById('setGachaCost').value = masterData.settings.gachaCost;
    document.getElementById('setEnableBuffs').checked = masterData.settings.enableBuffs !== false;
    document.getElementById('setAllowMarket').checked = masterData.settings.allowFriendMarket !== false; // 新增設定

    const scope = masterData.settings.prizeScope || 'global';
    document.querySelector(`input[name="prizeScope"][value="${scope}"]`).checked = true;
    updateScopeHint(scope);

    const currentTiers = getCurrentTiers();
    currentTiers.forEach((t, i) => document.getElementById(`prob${i}`).value = t.chance);

    document.getElementById('guestBindSection').style.display = isGuest ? 'block' : 'none';
    document.getElementById('userAccountSection').style.display = isGuest ? 'none' : 'block';
    if(!isGuest) document.getElementById('settingsEmailDisplay').innerText = currentUser.email;

    renderPrizeManager();
    renderSettingsChildList();
}

function updateScopeHint(scope) {
    const hint = document.getElementById('scopeHint');
    if(scope === 'global') hint.innerText = "目前模式：所有小孩共用同一套獎品清單。";
    else hint.innerText = "目前模式：當前小孩 (" + masterData.children[masterData.currentIdx].name + ") 擁有獨立獎品清單。";
}

function saveSettings() {
    masterData.settings.dailyInterest = parseFloat(document.getElementById('setDailyRate').value);
    masterData.settings.interestHour = parseInt(document.getElementById('setInterestHour').value);
    masterData.settings.fixedDepositRate = parseFloat(document.getElementById('setFixedRate').value);
    masterData.settings.fixedDepositDays = parseInt(document.getElementById('setFixedDays').value);
    masterData.settings.pityRareThreshold = parseInt(document.getElementById('setPityRare').value);
    masterData.settings.pityLegendaryThreshold = parseInt(document.getElementById('setPityLeg').value);
    masterData.settings.pityBigTarget = parseInt(document.getElementById('setPityTarget').value);
    masterData.settings.gachaCost = parseInt(document.getElementById('setGachaCost').value);
    masterData.settings.enableBuffs = document.getElementById('setEnableBuffs').checked;
    masterData.settings.allowFriendMarket = document.getElementById('setAllowMarket').checked; // 儲存設定
    masterData.settings.prizeScope = document.querySelector('input[name="prizeScope"]:checked').value;

    let newProbs = [];
    for(let i=0; i<6; i++) newProbs.push(parseFloat(document.getElementById(`prob${i}`).value));
    const targetTiers = getCurrentTiers();
    newProbs.forEach((p, i) => targetTiers[i].chance = p);

    saveData(); updateUI(); document.getElementById('settingsModal').style.display = 'none';
    Toast.fire({ icon: 'success', title: '設定已儲存' });
}

function renderSettingsChildList() {
    const list = document.getElementById('settingsChildList');
    list.innerHTML = masterData.children.map((c, i) => `
        <div class="child-row"><span>${c.name}</span><div>
            <button class="btn-mini-edit" onclick="renameChildSettings(${i})">改名</button>
            <button class="btn-mini-del" onclick="deleteChildSettings(${i})">刪除</button>
        </div></div>`).join('');
}

function addNewChildFromSettings() {
    const name = document.getElementById('settingsNewChildName').value;
    if (!name) return;
    masterData.children.push({ name: name, data: createNewChildData() });
    document.getElementById('settingsNewChildName').value = '';
    saveData(); renderSettingsChildList(); switchChild(masterData.currentIdx);
}

function renderPrizeManager() {
    const select = document.getElementById('tierSelect'); 
    const listDiv = document.getElementById('prizeManagerList'); 
    const currentTiers = getCurrentTiers(); 
    const tierData = currentTiers[parseInt(select.value)];
    select.style.borderColor = tierData.color; select.style.color = tierData.color; 
    
    if (tierData.rewards.length === 0) { listDiv.innerHTML = '<div style="padding:10px; text-align:center; color:#999;">無獎品</div>'; } 
    else { listDiv.innerHTML = tierData.rewards.map((reward, idx) => `<div class="prize-manage-item"><span>${reward}</span><div><button class="btn-mini-edit" onclick="editPrize(${parseInt(select.value)}, ${idx})">✏️</button><button class="btn-mini-del" onclick="removePrize(${parseInt(select.value)}, ${idx})">🗑️</button></div></div>`).join(''); }
}

function addCustomPrize() {
    const name = document.getElementById('newPrizeName').value.trim(); if(!name) return;
    getCurrentTiers()[parseInt(document.getElementById('tierSelect').value)].rewards.push(name);
    saveData(); document.getElementById('newPrizeName').value = ''; renderPrizeManager();
}

function fireConfetti() { const c = document.getElementById('confetti-canvas'); const ctx = c.getContext('2d'); c.width = window.innerWidth; c.height = window.innerHeight; let p = []; const colors = ['#f1c40f', '#e74c3c', '#3498db', '#9b59b6', '#2ecc71']; for(let i=0; i<150; i++) p.push({x: c.width/2, y: c.height/2, r: Math.random()*6+2, dx: Math.random()*10-5, dy: Math.random()*10-5, color: colors[Math.floor(Math.random()*colors.length)], life: 100}); function d() { ctx.clearRect(0,0,c.width,c.height); let active = false; p.forEach(k => { if(k.life>0){ active=true; ctx.beginPath(); ctx.arc(k.x, k.y, k.r, 0, Math.PI*2); ctx.fillStyle=k.color; ctx.fill(); k.x+=k.dx; k.y+=k.dy; k.dy+=0.2; k.life--; }}); if(active) requestAnimationFrame(d); else ctx.clearRect(0,0,c.width,c.height); } d(); }

// === 全域函式綁定 ===
window.switchChild = switchChild;
window.switchTab = switchTab;
window.startGacha = startGacha;
window.useItem = useItem;
window.addPoints = addPoints;
window.createDeposit = createDeposit;
window.redeemDeposit = redeemDeposit;
window.openSettings = openSettings;
window.saveSettings = saveSettings;
window.renderPrizeManager = renderPrizeManager;
window.addCustomPrize = addCustomPrize;
window.openAchievements = openAchievements;
window.showBadgeDetail = showBadgeDetail;
window.addNewChildFromSettings = addNewChildFromSettings;
window.toggleChildDropdown = function() { document.getElementById("childDropdown").classList.toggle("show"); };
window.closeSettings = function() { document.getElementById('settingsModal').style.display = 'none'; };
window.switchPrizeScope = function(scope) { updateScopeHint(scope); if(scope === 'individual' && (!data.tiers || data.tiers.length === 0)) data.tiers = JSON.parse(JSON.stringify(masterData.tiers)); renderPrizeManager(); };

// 綁定新功能
window.onPostClick = onPostClick;
window.submitPost = submitPost;
window.deletePost = deletePost; // 新增綁定
window.selectSocialBadge = selectSocialBadge;
window.showFriendRequests = showFriendRequests;
window.startSellItem = startSellItem;
window.cancelSellItem = cancelSellItem;
window.buyItem = buyItem;
window.renderFriendList = renderFriendList;

// 其他
window.enterPin = function(num) { if(currentPinInput.length<4) { currentPinInput+=num; updatePinDisplay(); if(currentPinInput.length===4) { if(pinContext==='login') { if(currentPinInput===masterData.settings.adminPin) { closePin(); performSwitchTab('tab-admin'); } else { document.getElementById('pinTitle').style.color="red"; setTimeout(()=>{document.getElementById('pinTitle').style.color="#2d3436";},1000); currentPinInput=""; updatePinDisplay(); } } else if(pinContext==='setup') { masterData.settings.adminPin=currentPinInput; saveData(); Swal.fire('密碼已設定！','','success'); closePin(); } } } };
window.clearPin = function() { currentPinInput = currentPinInput.slice(0, -1); updatePinDisplay(); };
window.closePin = function() { document.getElementById('pinModal').style.display = 'none'; };
window.startSetPin = function() { pinContext = 'setup'; currentPinInput = ""; document.getElementById('pinTitle').innerText = "請設定新密碼 (4位數字)"; document.getElementById('pinModal').style.display = 'flex'; updatePinDisplay(); };
window.removePin = function() { Swal.fire({ title: '確定移除密碼？', icon: 'warning', showCancelButton: true }).then((r) => { if (r.isConfirmed) { masterData.settings.adminPin = null; saveData(); Swal.fire('已移除密碼', '', 'success'); } }); };
function updatePinDisplay() { document.getElementById('pinDisplay').innerText = "*".repeat(currentPinInput.length); }
window.forgotPin = async function() { if (currentUser && currentUser.isAnonymous) return Swal.fire('遊客帳號', '無法重置', 'info'); const { value: p } = await Swal.fire({ title: '重置密碼鎖', input: 'password', showCancelButton: true }); if (p) { try { await reauthenticateWithCredential(currentUser, EmailAuthProvider.credential(currentUser.email, p)); masterData.settings.adminPin = null; saveData(); closePin(); Swal.fire('重置成功', '', 'success'); performSwitchTab('tab-admin'); } catch (e) { Swal.fire('密碼錯誤', '', 'error'); } } };
window.bindGuestAccount = function() { const e = document.getElementById('bindEmail').value, p = document.getElementById('bindPass').value; if(currentUser.isAnonymous) updateEmail(currentUser, e).then(() => updatePassword(currentUser, p)).then(() => { Swal.fire('轉正成功', '', 'success').then(()=>location.reload()); }).catch(err => Swal.fire('失敗', err.message, 'error')); };
window.triggerResetPassword = function() { if(currentUser.email) sendPasswordResetEmail(auth, currentUser.email).then(()=>Swal.fire('已寄出', '', 'success')); };
window.removePrize = function(t, r) { getCurrentTiers()[t].rewards.splice(r, 1); saveData(); renderPrizeManager(); };
window.editPrize = async function(t, r) { const tiers = getCurrentTiers(); const { value: n } = await Swal.fire({ input: 'text', inputValue: tiers[t].rewards[r], showCancelButton: true }); if(n) { tiers[t].rewards[r] = n; saveData(); renderPrizeManager(); } };
window.restoreDefaultPrizes = function() { if(masterData.settings.prizeScope==='individual') data.tiers=JSON.parse(JSON.stringify(DEFAULT_TIERS)); else masterData.tiers=JSON.parse(JSON.stringify(DEFAULT_TIERS)); saveData(); renderPrizeManager(); Swal.fire('已恢復', '', 'success'); };
window.writeToAuthor = async function() { const { value: t } = await Swal.fire({ input: 'textarea', showCancelButton: true }); if (t) { try { await addDoc(collection(db, "messages"), { content: t, sender: currentUser ? currentUser.email : "Guest", timestamp: new Date().toISOString() }); Swal.fire('已發送', '', 'success'); } catch (e) { Swal.fire('錯誤', e.message, 'error'); } } };
window.resetAll = function() { Swal.fire({ title: '確定清空重置？', icon: 'warning', showCancelButton: true, confirmButtonColor: '#d33' }).then((r) => { if(r.isConfirmed) { masterData.children=[{name:"寶貝1",data:createNewChildData()}]; masterData.currentIdx=0; saveData(); switchChild(0); Swal.fire('已重置', '', 'success'); } }); };
window.exportData = function() { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(masterData)], {type: "application/json"})); a.download = `backup.json`; a.click(); };
window.importData = function(input) { const f = input.files[0]; if (!f) return; const r = new FileReader(); r.onload = function(e) { try { const imp = JSON.parse(e.target.result); if(imp.children) masterData = imp; else { masterData.children = [{name:"寶貝1", data:imp}]; masterData.currentIdx=0; } saveData(); Swal.fire('還原成功', '', 'success'); switchChild(0); } catch(err) { Swal.fire('格式錯誤', '', 'error'); } }; r.readAsText(f); input.value = ''; };
window.renameChildSettings = async function(i) { const {value:n}=await Swal.fire({input:'text',inputValue:masterData.children[i].name,showCancelButton:true}); if(n){masterData.children[i].name=n; saveData(); renderSettingsChildList(); switchChild(masterData.currentIdx);} };
window.deleteChildSettings = function(i) { if(masterData.children.length<=1) return Swal.fire('無法刪除','至少保留一位','error'); masterData.children.splice(i,1); if(masterData.currentIdx>=masterData.children.length) masterData.currentIdx=0; saveData(); renderSettingsChildList(); switchChild(masterData.currentIdx); };

// === 遊戲核心：銀行 (保持不變) ===
function updateTimerAndDeposits() {
    if(!data) return;
    const now = new Date();
    let target = new Date(now); target.setHours(masterData.settings.interestHour, 0, 0, 0); if (now > target) target.setDate(target.getDate() + 1);
    const diff = target - now;
    const h = Math.floor((diff % (86400000)) / 3600000), m = Math.floor((diff % 3600000) / 60000), s = Math.floor((diff % 60000) / 1000);
    document.getElementById('interestTimer').innerText = `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
    
    const list = document.getElementById('depositList');
    const empty = document.getElementById('depositEmpty');
    if (data.deposits.length === 0) { list.innerHTML = ''; empty.style.display = 'block'; return; }
    empty.style.display = 'none';
    
    let html = '';
    const buffs = getBuffedSettings();
    
    data.deposits.forEach(d => {
        const end = new Date(d.endDate); const isMature = now >= end; const timeLeft = end - now;
        const startStr = new Date(d.startDate).toLocaleString();
        let timeStr = isMature ? "✅ 可領回" : `⏳ 剩 ${Math.floor(timeLeft / 86400000)}天${Math.floor((timeLeft % 86400000) / 3600000)}時`;
        
        const daysLocked = masterData.settings.fixedDepositDays;
        const rate = d.rateSnap !== undefined ? d.rateSnap : buffs.effectiveFixedRate;
        const total = d.amount * Math.pow(1 + rate, daysLocked);
        const profit = Math.floor(total - d.amount);

        html += `<div class="deposit-item">
                    <div class="deposit-header"><span>本金: ${d.amount}</span><span style="color:#00b894;">(+${profit})</span></div>
                    <div style="font-size:0.75rem; color:#aaa; margin-top:2px;">📅 ${startStr}</div>
                    <div style="font-size:0.75rem; color:#888;">💡 鎖定利率: ${(rate*100).toFixed(2)}%</div>
                    <div class="deposit-time">${timeStr}</div>
                    <button class="btn-redeem" onclick="redeemDeposit(${d.id})" ${isMature?'':'disabled'}>${isMature?'領取':'未到期'}</button>
                 </div>`;
    });
    list.innerHTML = html;
}

function checkDailyInterest() {
    const now = new Date(); const today = now.toDateString();
    if(now.getHours() < masterData.settings.interestHour) return;
    if(data.lastLoginDate !== today && data.score > 0) {
        const buffs = getBuffedSettings();
        const interest = Math.floor(data.score * buffs.effectiveDailyRate);
        if(interest > 0) {
            data.score += interest;
            data.history.push({ date: new Date().toLocaleDateString(), reason: "活存利息", amount: interest });
            Swal.fire({ title: '每日利息發放', text: `昨天的存款讓你獲得了 ${interest} 點！(利率: ${(buffs.effectiveDailyRate*100).toFixed(2)}%)`, icon: 'success', timer: 3000 });
        }
        data.lastLoginDate = today; saveData(); checkAchievements();
    } else if(data.lastLoginDate === "") { data.lastLoginDate = today; saveData(); }
}

function createDeposit() {
    const amt = parseInt(document.getElementById('depositAmount').value);
    if(!amt || amt <= 0 || amt > data.score) return Swal.fire('錯誤', "點數不足或輸入錯誤", 'error');
    const days = masterData.settings.fixedDepositDays;
    const buffs = getBuffedSettings();
    const rate = buffs.effectiveFixedRate;
    const total = amt * Math.pow(1 + rate, days);
    const estimatedProfit = Math.floor(total - amt);

    Swal.fire({
        title: '確定要定存嗎？',
        html: `存入: <b>${amt}</b> 點<br>鎖定: <b>${days}</b> 天<br>預計獲利: <b style="color:#00b894">+${estimatedProfit}</b> 點<br><small style="color:#e67e22">(適用利率: ${(rate*100).toFixed(2)}%)</small><br><br><span style="color:red;font-size:0.9rem">期間內絕對不能解約喔！</span>`,
        icon: 'question', showCancelButton: true, confirmButtonText: '存下去！', confirmButtonColor: '#00b894'
    }).then((result) => {
        if (result.isConfirmed) {
            data.score -= amt;
            const now = new Date(); const end = new Date(now); end.setDate(end.getDate() + days);
            data.deposits.push({ id: Date.now(), amount: amt, rateSnap: rate, startDate: now.toISOString(), endDate: end.toISOString(), status: 'active' });
            data.history.push({ date: new Date().toLocaleDateString(), reason: "申請定存", amount: -amt });
            saveData(); checkAchievements(); Swal.fire('存入成功', '努力存錢是好習慣！', 'success');
        }
    });
}

function redeemDeposit(id) {
    const idx = data.deposits.findIndex(d => d.id === id); if(idx===-1) return;
    const dep = data.deposits[idx];
    const days = masterData.settings.fixedDepositDays;
    const buffs = getBuffedSettings();
    const rate = dep.rateSnap !== undefined ? dep.rateSnap : buffs.effectiveFixedRate;
    
    const total = dep.amount * Math.pow(1 + rate, days);
    const profit = Math.floor(total - dep.amount);
    
    data.score += (dep.amount + profit);
    data.history.push({ date: new Date().toLocaleDateString(), reason: "定存領回", amount: (dep.amount+profit) });
    
    if (dep.amount >= 100) {
        const duration = Math.round((new Date(dep.endDate) - new Date(dep.startDate)) / (1000 * 60 * 60 * 24));
        data.statDepositDays = (data.statDepositDays || 0) + duration;
    }

    data.deposits.splice(idx, 1);
    saveData(); checkAchievements(); Swal.fire('定存到期', `本金 ${dep.amount} + 利息 ${profit} 已入帳！`, 'success');
}

// === 遊戲核心：成就與物品 (保持不變) ===
function checkAchievements() {
    if (!data.achievements) data.achievements = [];
    let hasNew = false;
    ACHIEVEMENT_LIST.forEach(ach => {
        if (!data.achievements.includes(ach.id)) {
            if (ach.condition(data)) {
                data.achievements.push(ach.id);
                hasNew = true;
                Swal.fire({ title: '🏆 解鎖成就！', html: `<div style="font-size:4rem; margin:10px 0;">${ach.icon}</div><h3>${ach.title}</h3><p>${ach.desc}</p>`, icon: 'success', timer: 4000, backdrop: `rgba(0,0,123,0.4) url("https://sweetalert2.github.io/images/nyan-cat.gif") left top no-repeat` });
                data.history.push({ date: new Date().toLocaleDateString(), reason: `達成成就: ${ach.title}`, amount: 0 });
            }
        }
    });
    if (hasNew) saveData();
}

function openAchievements() {
    if (!data.achievements) data.achievements = [];
    const html = ACHIEVEMENT_LIST.map(ach => {
        const isUnlocked = data.achievements.includes(ach.id);
        const statusClass = isUnlocked ? 'unlocked' : '';
        let progressHtml = (!isUnlocked && ach.getProgress) ? `<div class="progress-text">${ach.getProgress(data)}</div>` : '';
        return `<div class="badge-item ${statusClass}" onclick="showBadgeDetail('${ach.title}', '${ach.desc}', '${ach.icon}', ${isUnlocked}, '${ach.buffText || ''}')"><div class="badge-icon">${ach.icon}</div><div class="badge-name">${ach.title}</div>${progressHtml}</div>`;
    }).join('');
    Swal.fire({ title: '我的成就徽章', html: `<div class="badge-grid">${html}</div>`, width: 600, showConfirmButton: true, confirmButtonText: '太酷了' });
}

function showBadgeDetail(title, desc, icon, isUnlocked, buffText) {
    let buffHtml = '';
    if (buffText) buffHtml = masterData.settings.enableBuffs ? `<div style="background:#e8f8f5; color:#27ae60; padding:8px; border-radius:5px; margin-top:10px; font-weight:bold; font-size:0.9rem; border:1px dashed #2ecc71;">${buffText}</div>` : `<div style="background:#f1f2f6; color:#95a5a6; padding:8px; border-radius:5px; margin-top:10px; font-size:0.8rem;">(特殊能力已被家長停用)</div>`;

    const config = isUnlocked ? {
        title: '🏆 已獲得成就', html: `<div style="font-size:4rem; margin:10px 0; text-shadow: 0 0 10px gold;">${icon}</div><h3 style="color:#d35400">${title}</h3><p style="font-size:1.1rem; color:#2d3436;">${desc}</p>${buffHtml}`, icon: 'success', confirmButtonText: '棒棒噠'
    } : {
        title: '尚未解鎖', html: `<div style="font-size:3rem; margin:10px 0; opacity:0.3; filter:grayscale(1);">${icon}</div><p>提示：${desc}</p>${buffText ? '<div style="color:#aaa; font-size:0.8rem; margin-top:5px;">解鎖後可獲得特殊能力</div>' : ''}`, icon: 'question', confirmButtonText: '加油'
    };
    Swal.fire(config).then(() => openAchievements());
}

function useItem(idx) {
    const item = data.bag[idx]; 
    Swal.fire({
        title: '確定要使用嗎？', html: `這張卡片是：<b style="color:${item.color}">${item.reward}</b>`, icon: 'question', showCancelButton: true, confirmButtonText: '用掉！', cancelButtonText: '再等等', confirmButtonColor: '#ff7675'
    }).then((result) => {
        if (result.isConfirmed) {
            const match = item.reward.match(/增加點數(\d+)點/);
            if (match) { 
                const p = parseInt(match[1]); data.score += p; 
                data.history.push({ date: new Date().toLocaleDateString(), reason: `使用: ${item.reward}`, amount: p });
                Swal.fire('效果發動', `🎊 已增加 ${p} 點！`, 'success'); 
            } else {
                data.history.push({ date: new Date().toLocaleDateString(), reason: `使用: ${item.reward}`, amount: 0 });
                Swal.fire('已使用', '記得去找爸爸媽媽兌換喔！', 'success');
            }
            data.bag.splice(idx, 1); saveData();
        }
    });
}

function addPoints() {
    const r = document.getElementById('reasonIn').value, p = parseInt(document.getElementById('pointsIn').value);
    if(!r || !p) return Swal.fire('提示', "請輸入原因和點數", 'info');
    data.score += p; 
    data.history.push({ date: new Date().toLocaleDateString(), reason: r, amount: p });
    saveData(); checkAchievements(); 
    Toast.fire({ icon: 'success', title: p >= 0 ? '點數已發放' : '點數已扣除' });
    document.getElementById('reasonIn').value = '';
}